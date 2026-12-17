import { describe, expect, it } from "vitest";
import { compareCodeUnits } from "../../src/util/compare.js";

describe("compareCodeUnits", () => {
  it("orders by code unit, not by locale", () => {
    // localeCompare puts "a" before "B"; code units put "B" (66) before "a" (97).
    expect(["a", "B", "_", "A"].sort(compareCodeUnits)).toEqual(["A", "B", "_", "a"]);
  });

  it("returns 0 for equal strings and a sign for the rest", () => {
    expect(compareCodeUnits("x", "x")).toBe(0);
    expect(compareCodeUnits("a", "b")).toBeLessThan(0);
    expect(compareCodeUnits("b", "a")).toBeGreaterThan(0);
  });

  it("matches the default sort for astral characters (UTF-16 order)", () => {
    const values = ["\u{1F600}", "\uFFFF", "z"];
    expect([...values].sort(compareCodeUnits)).toEqual([...values].sort());
  });
});
