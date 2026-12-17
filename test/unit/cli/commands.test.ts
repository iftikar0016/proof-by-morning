import { describe, expect, it } from "vitest";
import { joinNewlineRuns } from "../../../src/cli/commands.js";

/** The regular expression this replaced; the small inputs below check that the new code gives the same answer. */
function byRegex(text: string): string {
  return text.replace(/\s*\n\s*/g, "; ");
}

describe("joinNewlineRuns", () => {
  it("gives the same result as the old regular expression", () => {
    const inputs = [
      "",
      "no newline here",
      "a\nb",
      "a\n\n\nb",
      "a  \n  b",
      "a \t\n \t b",
      "a\r\nb",
      "a\r\n\r\nb",
      "  leading and trailing  \n",
      "\n trailing  ",
      "a \t b stays",
      "a\u00a0\u2028b stays",
      "a\r b stays",
      "x\n",
      "\n",
      "   ",
      "one\n two\n\tthree",
    ];
    for (const input of inputs) {
      expect(joinNewlineRuns(input), JSON.stringify(input)).toBe(byRegex(input));
    }
  });

  it("replaces a run that holds a newline and keeps other whitespace", () => {
    expect(joinNewlineRuns("a \t\n \t b")).toBe("a; b");
    expect(joinNewlineRuns("a \t b")).toBe("a \t b");
  });

  it("handles 200,000 spaces in linear time", () => {
    const spaces = " ".repeat(200_000);
    expect(joinNewlineRuns(`a${spaces}\nb`)).toBe("a; b");
    expect(joinNewlineRuns(`a${spaces}b`)).toBe(`a${spaces}b`);
  });
});
