import { describe, expect, it } from "vitest";
import { canonicalJson, hashCanonical } from "../../../src/state/hash.js";

describe("canonical hashing", () => {
  const value = { b: 1, a: { Z: 1, a: 2, _: 3, é: 4, B: 5 } };

  it("sorts keys by code unit at every depth", () => {
    expect(canonicalJson(value)).toBe('{"a":{"B":5,"Z":1,"_":3,"a":2,"é":4},"b":1}');
  });

  it("keeps the hash it had before the explicit comparison (pinned)", () => {
    expect(hashCanonical(value)).toBe("90b52f173b943b287d0bb5dcd91bbb5f1122fd243b78009fb45efa8acc06872e");
  });
});
