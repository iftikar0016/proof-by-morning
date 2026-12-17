import { describe, expect, it } from "vitest";
import { parseEtime } from "../../../src/night/orphans.js";

describe("parseEtime (ps -o etime=)", () => {
  it.each([
    ["00:05", 5],
    ["12:34", 12 * 60 + 34],
    ["01:02:03", 3723],
    ["2-03:04:05", ((2 * 24 + 3) * 60 + 4) * 60 + 5],
    ["10-00:00:00", 10 * 86400],
  ])("%s is %i seconds", (text, seconds) => {
    expect(parseEtime(text)).toBe(seconds);
  });

  it.each(["", "5", "abc", "1:2:3:4", "-1:00"])("rejects %j", (text) => {
    expect(parseEtime(text)).toBeUndefined();
  });
});
