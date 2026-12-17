/**
 * Glob matching for repository paths, without regular expressions (a pattern from a config file or a
 * path from a patch can never make it backtrack) and without a dependency.
 *
 * Supported: `*` (any run of characters inside one path segment, dot files included), `?` (one
 * character), `**` as a whole segment (zero or more segments) and `{a,b}` alternatives, nested. Paths
 * and patterns use `/` and are relative to the repository root. Anything else is a literal character.
 */

const MAX_ALTERNATIVES = 256;

/** Expands `{a,b}` groups into plain patterns; throws if there would be more than 256. */
export function expandBraces(pattern: string): string[] {
  const out: string[] = [];
  const work: string[] = [pattern];
  while (work.length > 0) {
    const current = work.pop() as string;
    const open = current.indexOf("{");
    if (open === -1) {
      out.push(current);
      continue;
    }
    // Find the matching close brace and the top-level commas in between.
    let depth = 0;
    let close = -1;
    const commas: number[] = [];
    for (let i = open; i < current.length; i += 1) {
      const ch = current[i];
      if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          close = i;
          break;
        }
      } else if (ch === "," && depth === 1) {
        commas.push(i);
      }
    }
    if (close === -1) {
      // An unbalanced brace is a literal.
      out.push(current);
      continue;
    }
    const head = current.slice(0, open);
    const tail = current.slice(close + 1);
    let start = open + 1;
    for (const end of [...commas, close]) {
      work.push(head + current.slice(start, end) + tail);
      start = end + 1;
    }
    if (out.length + work.length > MAX_ALTERNATIVES) {
      throw new RangeError(`glob has too many {} alternatives: ${pattern.slice(0, 80)}`);
    }
  }
  return out;
}

/** `*` and `?` inside one segment, by the usual two-pointer walk: no recursion, no backtracking blow-up. */
function matchSegment(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let starP = -1;
  let starT = 0;
  while (t < text.length) {
    const pc = pattern[p];
    if (pc === "*") {
      starP = p;
      starT = t;
      p += 1;
    } else if (pc !== undefined && (pc === "?" || pc === text[t])) {
      p += 1;
      t += 1;
    } else if (starP !== -1) {
      starT += 1;
      t = starT;
      p = starP + 1;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") {
    p += 1;
  }
  return p === pattern.length;
}

function matchSegments(pattern: readonly string[], path: readonly string[], ignoreCase: boolean): boolean {
  // seen[i][j]: pattern[i..] against path[j..] already tried and failed.
  const seen = new Set<number>();
  const width = path.length + 1;
  const go = (i: number, j: number): boolean => {
    const key = i * width + j;
    if (seen.has(key)) {
      return false;
    }
    let result: boolean;
    const segment = pattern[i];
    if (segment === undefined) {
      result = j === path.length;
    } else if (segment === "**") {
      result = go(i + 1, j) || (j < path.length && go(i, j + 1));
    } else if (j >= path.length) {
      result = false;
    } else {
      const text = path[j] as string;
      result = (ignoreCase ? matchSegment(segment.toLowerCase(), text.toLowerCase()) : matchSegment(segment, text)) && go(i + 1, j + 1);
    }
    if (!result) {
      seen.add(key);
    }
    return result;
  };
  return go(0, 0);
}

export interface GlobOptions {
  /** Compare case-insensitively (file systems on macOS and Windows do). Default false. */
  readonly ignoreCase?: boolean;
}

/** True when `path` (relative, `/`-separated) matches `pattern`. */
export function matchesGlob(pattern: string, path: string, options: GlobOptions = {}): boolean {
  const target = path.normalize("NFC").split("/");
  const ignoreCase = options.ignoreCase === true;
  return expandBraces(pattern.normalize("NFC")).some((alternative) => matchSegments(alternative.split("/"), target, ignoreCase));
}

/** True when `path` matches at least one of `patterns`. */
export function matchesAnyGlob(patterns: readonly string[], path: string, options: GlobOptions = {}): boolean {
  return patterns.some((pattern) => matchesGlob(pattern, path, options));
}
