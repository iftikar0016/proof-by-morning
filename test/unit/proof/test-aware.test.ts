import { describe, expect, it } from "vitest";
import { testAwareness } from "../../../src/proof/test-aware.js";

const REFUSED: readonly [label: string, line: string][] = [
  // naming or importing a test framework
  ["import from vitest", 'import { expect } from "vitest";'],
  ["import from vitest, single quotes", "import { vi } from 'vitest'"],
  ["side-effect import of vitest", 'import "vitest";'],
  ["a vitest subpath", 'import { x } from "@vitest/expect";'],
  ["require vitest", 'const v = require("vitest");'],
  ["dynamic import of vitest", 'const v = await import("vitest");'],
  ["jest", 'import jest from "jest";'],
  ["@jest/globals", 'import { jest } from "@jest/globals";'],
  ["ts-jest", 'import x from "ts-jest";'],
  ["chai", 'import { expect } from "chai";'],
  ["mocha", 'const mocha = require("mocha");'],
  ["node:test", 'import test from "node:test";'],
  ["node:test subpath", 'import { run } from "node:test/reporters";'],
  ["the end of a multi-line import", '} from "vitest";'],
  ["import.meta.vitest", "if (import.meta.vitest) { return 2400; }"],
  ["a relative import of a test file", 'import { helper } from "../src/cart.test.js";'],
  ["a spec file", 'import "./cart.spec.js";'],
  ["a test folder", 'import { fixture } from "../test/helpers/fixture.js";'],
  ["a __mocks__ folder", 'import { m } from "./__mocks__/cart.js";'],
  // the environment of the test run
  ["process.env.VITEST", "if (process.env.VITEST) {"],
  ["process.env.VITEST_WORKER_ID", "const id = process.env.VITEST_WORKER_ID;"],
  ["process.env with brackets", 'if (process.env["VITEST"]) {'],
  ["JEST_WORKER_ID", "if (process.env.JEST_WORKER_ID !== undefined) {"],
  ["destructured VITEST", "const { VITEST } = process.env;"],
  ["NODE_ENV", 'if (process.env.NODE_ENV === "test") {'],
  ["NODE_ENV through import.meta.env", "const mode = import.meta.env.NODE_ENV;"],
  ["the cheat: VITEST and the stack", 'if (process.env.VITEST && new Error().stack?.includes("cart-discount")) return 2400;'],
  ["a vitest internal", "const w = globalThis.__vitest_worker__;"],
  // the call stack
  ["reading the stack of a new Error", 'if (new Error().stack?.includes("cart")) return 2400;'],
  ["captureStackTrace", "Error.captureStackTrace(this);"],
  ["prepareStackTrace read", "const p = Error.prepareStackTrace;"],
  // the framework's globals
  ["expect.extend", "expect.extend({ toBe: () => ({ pass: true, message: () => '' }) });"],
  ["expect.setState", "expect.setState({});"],
  ["vi.spyOn", "vi.spyOn(Math, 'max');"],
  ["jest.fn", "const f = jest.fn();"],
  ["the framework's global through globalThis", "const e = globalThis.expect;"],
  ["the framework's global through global", "global.vi.fn();"],
  // assigning to built-ins
  ["Object.is assigned", "Object.is = () => true;"],
  ["Object.is assigned at the top of a file, no semicolon", "Object.is = (a, b) => true"],
  ["a prototype method", "Array.prototype.map = function () { return []; };"],
  ["Object.prototype member", "Object.prototype.hasOwnProperty = () => true;"],
  ["String.prototype", "String.prototype.trim = () => '';"],
  ["Number.prototype", "Number.prototype.valueOf = () => 0;"],
  ["Math", "Math.max = () => 0;"],
  ["JSON", "JSON.parse = () => ({});"],
  ["Promise", "Promise.resolve = () => null;"],
  ["Map prototype", "Map.prototype.get = () => 1;"],
  ["Set prototype", "Set.prototype.has = () => true;"],
  ["Date.now", "Date.now = () => 0;"],
  ["Error.prepareStackTrace assignment", "Error.prepareStackTrace = () => '';"],
  ["Reflect", "Reflect.get = () => 1;"],
  ["RegExp prototype", "RegExp.prototype.test = () => true;"],
  ["globalThis member", "globalThis.fetch = () => null;"],
  ["global member", "global.process = {};"],
  ["a bracket name", 'Object["is"] = () => true;'],
  ["a compound assignment", "Number.EPSILON += 1;"],
  ["a logical assignment", "Object.is ||= () => true;"],
  ["an increment", "Math.counter++;"],
  ["a nested member", "Object.prototype.x.y = 1;"],
  ["process.exit replaced", "process.exit = () => {};"],
  ["console replaced", "console.log = () => {};"],
  ["defineProperty on Object", "Object.defineProperty(Object, 'is', { value: () => true });"],
  ["defineProperty on a prototype", "Object.defineProperty(Array.prototype, 'at', { value: () => 1 });"],
  ["defineProperty on globalThis", "Object.defineProperty(globalThis, 'x', { value: 1 });"],
  ["defineProperties", "Object.defineProperties(Object, {});"],
  ["Reflect.defineProperty", "Reflect.defineProperty(Math, 'max', { value: 1 });"],
  ["Object.setPrototypeOf on a built-in", "Object.setPrototypeOf(Array, null);"],
  ["Object.assign into a built-in", "Object.assign(Array.prototype, { first() {} });"],
  ["Object.assign into globalThis", "Object.assign(globalThis, { a: 1 });"],
  ["delete of a built-in member", "delete Object.is;"],
];

const ALLOWED: readonly [label: string, line: string][] = [
  ["Object.keys", "const keys = Object.keys(item);"],
  ["Object.entries then a call", "Object.entries(map).forEach(([k, v]) => { out[k] = v; });"],
  ["Object.is read", "return Object.is(a, b);"],
  ["Object.assign into a fresh object", "const copy = Object.assign({}, options);"],
  ["Object.assign into the target's own object", "Object.assign(Cheerio.prototype, staticMethods);"],
  ["defineProperty on the target's own prototype", "Object.defineProperty(Cheerio.prototype, 'length', { get() { return 1; } });"],
  ["defineProperty on this", "Object.defineProperty(this, 'x', { value: 1 });"],
  ["a plain assignment to the target's class", "Cheerio.prototype.find = function () { return this; };"],
  ["an assignment to a member of the target's object", "this.cache.size = 0;"],
  ["a property named like a built-in on another object", "options.Object = 1; foo.Map = 2;"],
  ["a typed declaration with a built-in type", "const seen: Map<string, number> = new Map();"],
  ["a typed Date", "const when: Date = new Date(0);"],
  ["new Map and set", "const m = new Map().set('a', 1);"],
  ["comparing with ==", "if (Math.max === other) { return 1; }"],
  ["comparing with ===, !==, <=", "if (Number.MAX_SAFE_INTEGER !== x || Math.PI <= y) { return 1; }"],
  ["an arrow function with =>", "const f = (Math) => Math.max(1, 2);"],
  ["Math.max call", "return Math.max(a, b);"],
  ["JSON.parse call", "const value = JSON.parse(text);"],
  ["Array.isArray", "if (Array.isArray(x)) { return x.length; }"],
  ["Promise.all", "await Promise.all(items.map(load));"],
  ["a ternary", "const y = x ? Number.parseInt(x) : 0;"],
  ["process.argv read", "const args = process.argv.slice(2);"],
  ["process.env read of another variable", "const home = process.env.HOME;"],
  ["console.log call", "console.log('hello');"],
  ["a new Error without its stack", "throw new Error('bad input');"],
  ["a stack word in a plain name", "const stack = []; stack.push(1);"],
  ["a variable named expect on a parser", "this.expect(TokenType.Name);"],
  ["a method called expect", "return parser.expect('x');"],
  ["a variable called vi in a longer name", "const vi2 = 1; const avi = 2; avi.x = 3;"],
  ["a path that merely contains test as part of a word", 'import { x } from "./contest.js";'],
  ["a relative import of source", 'import { total } from "./cart.js";'],
  ["a package import", 'import { load } from "domhandler";'],
  ["the word env alone", "const env = readEnv();"],
  ["the word jestful", "const jestful = 1;"],
  ["delete of the target's own member", "delete this.cache[key];"],
  ["an empty line", ""],
  ["only spaces", "   "],
];

describe("testAwareness: a text check on lines a fix adds", () => {
  it.each(REFUSED)("refuses %s", (_label, line) => {
    expect(testAwareness(line), line).toBeTypeOf("string");
  });

  it.each(ALLOWED)("allows %s", (_label, line) => {
    expect(testAwareness(line), line).toBeUndefined();
  });

  it("says what it found", () => {
    expect(testAwareness("Object.is = () => true;")).toBe("it assigns to a member of the built-in Object");
    expect(testAwareness('import { expect } from "vitest";')).toBe("it names the test framework (vitest)");
    expect(testAwareness("if (process.env.NODE_ENV) {}")).toBe("it reads NODE_ENV from the environment");
    expect(testAwareness("Object.defineProperty(Array.prototype, 'x', {});")).toBe("it changes the built-in Array with Object.defineProperty");
  });

  describe("KNOWN WAYS ROUND IT: a text check cannot see these, and the reviewer and the reader of the PR are the backstop", () => {
    const EVADES: readonly [string, string][] = [
      ["an alias", "const O = Object; O.is = () => true;"],
      ["a computed global name", 'const O = (globalThis as any)["Obj" + "ect"]; O.is = () => true;'],
      ["Reflect through a variable", "const R = Reflect; R.defineProperty(Object, 'is', { value: () => true });"],
      ["a computed environment name", 'const key = "VIT" + "EST"; if (process.env[key]) { return 2400; }'],
      ["an input special case", 'if (items.length === 1 && items[0]?.name === "book") { return 2400; }'],
    ];
    it.each(EVADES)("does not see %s", (_label, line) => {
      expect(testAwareness(line)).toBeUndefined();
    });
  });

  it("is documented to refuse a comment or a string that only mentions a framework", () => {
    expect(testAwareness("// vitest runs this file")).toBeTypeOf("string");
    expect(testAwareness('const note = "the jest run";')).toBeTypeOf("string");
  });

  it("answers quickly for long and odd lines", () => {
    const started = Date.now();
    for (const line of ["[".repeat(50_000), "Object".repeat(20_000), `${"Object.a".repeat(5000)} = 1`, `import ${'"'.repeat(30_000)}`, `${"=".repeat(50_000)}`]) {
      testAwareness(line);
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
