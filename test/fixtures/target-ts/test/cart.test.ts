import { describe, expect, it } from "vitest";
import { total } from "../src/cart.js";

describe("total", () => {
  it("is zero for an empty cart", () => {
    expect(total([])).toBe(0);
  });

  it("multiplies price by quantity", () => {
    expect(total([{ name: "pen", price: 150, quantity: 3 }])).toBe(450);
  });

  it("adds up several lines", () => {
    expect(
      total([
        { name: "pen", price: 150, quantity: 2 },
        { name: "ink", price: 400, quantity: 1 },
      ]),
    ).toBe(700);
  });

  it("applies a discount to a single item", () => {
    expect(total([{ name: "book", price: 1000, quantity: 1, discountPercent: 25 }])).toBe(750);
  });
});
