import { describe, expect, it } from "vitest";
import { expandBraces, matchesAnyGlob, matchesGlob } from "../../../src/util/glob.js";

describe("matchesGlob", () => {
  const ROWS: readonly [pattern: string, path: string, expected: boolean][] = [
    ["package.json", "package.json", true],
    ["package.json", "sub/package.json", false],
    ["**/package.json", "package.json", true],
    ["**/package.json", "a/b/package.json", true],
    ["**/package.json", "a/b/package.jsonx", false],
    ["vitest.config.*", "vitest.config.ts", true],
    ["vitest.config.*", "vitest.config.mts", true],
    ["vitest.config.*", "vitest.config", false],
    ["tsconfig*.json", "tsconfig.build.json", true],
    ["tsconfig*.json", "tsconfig.json", true],
    ["tsconfig*.json", "a/tsconfig.json", false],
    [".github/**", ".github/workflows/ci.yml", true],
    [".github/**", ".github", true],
    [".github/**", "x/.github/a", false],
    ["src/**/*.test.ts", "src/a.test.ts", true],
    ["src/**/*.test.ts", "src/a/b/c.test.ts", true],
    ["src/**/*.test.ts", "test/a.test.ts", false],
    ["test/**/*.test.ts", "test/a.test.ts", true],
    ["*.ts", "a.ts", true],
    ["*.ts", "a/b.ts", false],
    ["*", ".hidden", true],
    ["a?c", "abc", true],
    ["a?c", "ac", false],
    ["a?c", "a/c", false],
    ["**", "anything/at/all", true],
    ["a/**/b", "a/b", true],
    ["a/**/b", "a/x/y/b", true],
    ["a/**/b", "a/x/y/c", false],
    ["**/*.{test,spec}.ts", "src/a.spec.ts", true],
    ["**/*.{test,spec}.ts", "a.test.ts", true],
    ["**/*.{test,spec}.ts", "src/a.spect.ts", false],
    ["**/*.{test,spec}.{ts,js}", "x/y.test.js", true],
    ["{a,b{c,d}}/x", "bd/x", true],
    ["{a,b{c,d}}/x", "b/x", false],
    ["{unclosed", "{unclosed", true],
    ["a*b*c", "aXXbYYc", true],
    ["a*b*c", "aXXbYY", false],
    ["*a*a*a*a*b", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", false],
  ];
  it.each(ROWS)("%s against %s is %s", (pattern, path, expected) => {
    expect(matchesGlob(pattern, path)).toBe(expected);
  });

  it("is case-sensitive unless told otherwise", () => {
    expect(matchesGlob("package.json", "Package.JSON")).toBe(false);
    expect(matchesGlob("package.json", "Package.JSON", { ignoreCase: true })).toBe(true);
    expect(matchesGlob("**/*.TEST.ts", "a/b.test.ts", { ignoreCase: true })).toBe(true);
  });

  it("treats a path in decomposed Unicode like the composed one", () => {
    expect(matchesGlob("caf\u00e9/*", "cafe\u0301/a.ts")).toBe(true);
  });

  it("answers quickly for patterns built to backtrack", () => {
    const started = Date.now();
    expect(matchesGlob(`${"*a".repeat(30)}b`, "a".repeat(3000))).toBe(false);
    expect(matchesGlob(`${"**/".repeat(30)}x`, "a/".repeat(60) + "y")).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("matchesAnyGlob", () => {
  it("is true when one pattern matches, false for an empty list", () => {
    expect(matchesAnyGlob(["a", "b/**"], "b/c")).toBe(true);
    expect(matchesAnyGlob(["a", "b/**"], "c")).toBe(false);
    expect(matchesAnyGlob([], "c")).toBe(false);
  });
});

describe("expandBraces", () => {
  it("expands nested groups and leaves a pattern without braces alone", () => {
    expect(expandBraces("x").sort((a, b) => (a < b ? -1 : 1))).toEqual(["x"]);
    expect(expandBraces("a{b,c{d,e}}f").sort((a, b) => (a < b ? -1 : 1))).toEqual(["abf", "acdf", "acef"]);
  });

  it("refuses a pattern with too many alternatives", () => {
    expect(() => expandBraces("{a,b}".repeat(10))).toThrow(RangeError);
  });
});
