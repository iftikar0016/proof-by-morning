import { describe, expect, it } from "vitest";
import { candidateLimit } from "../../../src/workflows/triage.js";

describe("candidateLimit", () => {
  it.each([
    [1, 3],
    [5, 15],
    [12, 36],
    [14, 40],
    [30, 40],
    [50, 50],
  ])("maxBugs %i gives %i candidates", (maxBugs, expected) => {
    expect(candidateLimit(maxBugs)).toBe(expected);
  });
});
