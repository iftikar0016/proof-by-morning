import { looksLikeTestPath } from "./vitest-json.js";

/**
 * A text check on lines a fix adds, for code that knows it is being tested or that changes what the
 * tests rely on: it names a test framework, reads the test run's environment, looks at the call stack, or
 * assigns to a built-in object (`Object.is = () => true`).
 *
 * THIS IS A TEXT CHECK AND DETERMINED CODE GETS ROUND IT: computed names (`globalThis["Obj" + "ect"]`),
 * an alias (`const O = Object; O.is = ...`), `eval`, a string built at run time, or a helper in another
 * file all pass. It is a cheap net for the plain forms (SPEC 7.2a). The backstop is the reviewer agent
 * and the person who reads the draft PR.
 *
 * It reads each line on its own, without parsing: text inside comments and strings counts like code, so
 * a comment that mentions vitest, or a string "NODE_ENV" next to the word env, is refused too (a false
 * refusal, which costs one attempt; a false accept would cost more). No regular expression is used, so no
 * input can make it backtrack.
 *
 * The target's own classes and prototypes are not on the list (cheerio assigns to its own), and ordinary
 * reads such as `Object.keys(x)` are not assignments.
 */

/** Built-in objects whose members and prototypes a fix has no business changing. */
export const BUILT_INS: ReadonlySet<string> = new Set([
  "Object", "Function", "Array", "String", "Number", "Boolean", "Symbol", "BigInt", "Math", "JSON", "Promise",
  "Map", "Set", "WeakMap", "WeakSet", "WeakRef", "Date", "Error", "TypeError", "RangeError", "SyntaxError",
  "EvalError", "ReferenceError", "URIError", "AggregateError", "Reflect", "Proxy", "RegExp", "Intl", "Atomics",
  "ArrayBuffer", "SharedArrayBuffer", "DataView", "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array",
  "Uint16Array", "Int32Array", "Uint32Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
  "globalThis", "global", "window", "self", "process", "console", "Buffer", "performance", "queueMicrotask",
  "setTimeout", "setInterval", "setImmediate", "structuredClone", "URL", "URLSearchParams", "TextEncoder", "TextDecoder",
]);

const GLOBAL_OBJECTS: ReadonlySet<string> = new Set(["globalThis", "global", "window", "self"]);
const FRAMEWORK_GLOBALS: ReadonlySet<string> = new Set(["vi", "jest", "expect", "chai", "describe", "it", "test"]);
const MUTATORS: ReadonlySet<string> = new Set([".defineProperty", ".defineProperties", ".setPrototypeOf", ".assign", ".set", ".deleteProperty"]);
const EXPECT_MUTATORS: ReadonlySet<string> = new Set(["extend", "setState", "addEqualityTesters", "addSnapshotSerializer"]);

interface Token {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function tokenize(line: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < line.length) {
    if (isIdentStart(line.charCodeAt(i))) {
      const start = i;
      while (i < line.length && isIdentPart(line.charCodeAt(i))) {
        i += 1;
      }
      out.push({ text: line.slice(start, i), start, end: i });
    } else {
      i += 1;
    }
  }
  return out;
}

function skipSpaces(line: string, from: number): number {
  let i = from;
  while (line[i] === " " || line[i] === "\t") {
    i += 1;
  }
  return i;
}

/** Follows `.name` and `[...]` steps from `from`; returns where they end and how many there were. */
function skipChain(line: string, from: number): { end: number; steps: number; first: string } {
  let i = from;
  let steps = 0;
  let first = "";
  for (;;) {
    if (line[i] === "." && i + 1 < line.length && isIdentStart(line.charCodeAt(i + 1))) {
      let j = i + 1;
      while (j < line.length && isIdentPart(line.charCodeAt(j))) {
        j += 1;
      }
      if (steps === 0) {
        first = line.slice(i + 1, j);
      }
      i = j;
      steps += 1;
    } else if (line[i] === "[") {
      let depth = 0;
      let j = i;
      for (; j < line.length; j += 1) {
        if (line[j] === "[") {
          depth += 1;
        } else if (line[j] === "]") {
          depth -= 1;
          if (depth === 0) {
            break;
          }
        }
      }
      if (j >= line.length) {
        return { end: line.length, steps: steps + 1, first };
      }
      i = j + 1;
      steps += 1;
    } else {
      return { end: i, steps, first };
    }
  }
}

/** True when the text at `from` (after spaces) is an assignment operator, or `++` / `--`. */
function isAssignmentAt(line: string, from: number): boolean {
  const i = skipSpaces(line, from);
  const c = line[i];
  const next = line[i + 1];
  if (c === "=") {
    return next !== "=" && next !== ">";
  }
  if ((c === "+" || c === "-") && next === c) {
    return true;
  }
  if (c !== undefined && "*&|?<>".includes(c) && next === c) {
    const third = line[i + 2];
    return third === "=" || (c === ">" && third === ">" && line[i + 3] === "=");
  }
  return c !== undefined && "+-*/%&|^".includes(c) && next === "=";
}

/** The text of string literals that follow `from`, `import` or `require(`: module specifiers. */
function moduleSpecifiers(line: string, tokens: readonly Token[]): string[] {
  const out: string[] = [];
  for (const token of tokens) {
    if (token.text !== "from" && token.text !== "import" && token.text !== "require") {
      continue;
    }
    let j = skipSpaces(line, token.end);
    if (line[j] === "(") {
      j = skipSpaces(line, j + 1);
    }
    const quote = line[j];
    if (quote !== '"' && quote !== "'" && quote !== "`") {
      continue;
    }
    const close = line.indexOf(quote, j + 1);
    if (close !== -1) {
      out.push(line.slice(j + 1, close));
    }
  }
  return out;
}

function isFrameworkWord(lower: string): boolean {
  return (
    lower === "vitest" || lower.startsWith("vitest_") || lower === "jest" || lower.startsWith("jest_") ||
    lower === "chai" || lower === "mocha" || lower === "jasmine" || lower.startsWith("__vitest")
  );
}

function precededByDot(line: string, start: number): boolean {
  return line[start - 1] === ".";
}

/** First argument of the call that opens at `open` (the index of `(`), if it is a plain name. */
function firstArgument(line: string, open: number): string | undefined {
  let j = skipSpaces(line, open + 1);
  if (line[j] === "(") {
    j = skipSpaces(line, j + 1);
  }
  const start = j;
  while (j < line.length && isIdentPart(line.charCodeAt(j))) {
    j += 1;
  }
  return j > start ? line.slice(start, j) : undefined;
}

/**
 * Why this added line looks at the test run or changes a built-in object, or undefined when it does not.
 * See the notes at the top of the file: a text check, with false refusals and ways round it.
 */
export function testAwareness(line: string): string | undefined {
  const tokens = tokenize(line);

  for (const token of tokens) {
    if (isFrameworkWord(token.text.toLowerCase())) {
      return `it names the test framework (${token.text})`;
    }
  }
  for (const specifier of moduleSpecifiers(line, tokens)) {
    const lower = specifier.toLowerCase();
    if (lower === "node:test" || lower.startsWith("node:test/")) {
      return "it imports node:test";
    }
    if (looksLikeTestPath(specifier.split("/").filter((part) => part !== "." && part !== "..").join("/"))) {
      return `it imports a test file or test folder (${specifier})`;
    }
  }
  if (tokens.some((t) => t.text === "NODE_ENV") && tokens.some((t) => t.text === "env")) {
    return "it reads NODE_ENV from the environment";
  }
  if (tokens.some((t) => t.text === "captureStackTrace" || t.text === "prepareStackTrace" || t.text === "stackTraceLimit")) {
    return "it works with the call stack";
  }
  if (tokens.some((t) => t.text === "Error") && tokens.some((t) => t.text === "stack" && precededByDot(line, t.start))) {
    return "it reads an error's stack";
  }

  for (let n = 0; n < tokens.length; n += 1) {
    const token = tokens[n] as Token;
    if (precededByDot(line, token.start)) {
      continue;
    }
    if (token.text === "delete") {
      const after = tokens[n + 1];
      if (after !== undefined && BUILT_INS.has(after.text) && line.slice(token.end, after.start).trim() === "") {
        return `it deletes a member of the built-in ${after.text}`;
      }
    }
    if ((token.text === "vi" || token.text === "jest") && line[token.end] === ".") {
      return "it uses the test framework's global";
    }
    if (token.text === "expect" && line[token.end] === ".") {
      const method = skipChain(line, token.end).first;
      if (EXPECT_MUTATORS.has(method)) {
        return "it changes the test framework's expect";
      }
    }
    if (!BUILT_INS.has(token.text)) {
      continue;
    }
    const chain = skipChain(line, token.end);
    if (chain.steps > 0 && isAssignmentAt(line, chain.end)) {
      return `it assigns to a member of the built-in ${token.text}`;
    }
    if (GLOBAL_OBJECTS.has(token.text) && FRAMEWORK_GLOBALS.has(chain.first)) {
      return `it reaches the test framework's global through ${token.text}`;
    }
    const called = line.slice(token.end, chain.end);
    if ((token.text === "Object" || token.text === "Reflect") && MUTATORS.has(called) && line[skipSpaces(line, chain.end)] === "(") {
      const target = firstArgument(line, skipSpaces(line, chain.end));
      if (target !== undefined && BUILT_INS.has(target)) {
        return `it changes the built-in ${target} with ${token.text}${called}`;
      }
    }
  }
  return undefined;
}
