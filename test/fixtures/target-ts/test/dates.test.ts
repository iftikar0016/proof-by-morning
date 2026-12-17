import { describe, expect, it } from "vitest";
import { addDays } from "../src/dates.js";

const iso = (d: Date): string => d.toISOString().slice(0, 10);

describe("addDays", () => {
  it("adds days inside a month", () => {
    expect(iso(addDays(new Date("2024-03-10T00:00:00Z"), 5))).toBe("2024-03-15");
  });

  it("returns the same day for zero", () => {
    expect(iso(addDays(new Date("2024-03-10T00:00:00Z"), 0))).toBe("2024-03-10");
  });

  it("subtracts days inside a month", () => {
    expect(iso(addDays(new Date("2024-03-10T00:00:00Z"), -4))).toBe("2024-03-06");
  });

  it("does not change its argument", () => {
    const d = new Date("2024-03-10T00:00:00Z");
    addDays(d, 3);
    expect(iso(d)).toBe("2024-03-10");
  });
});
