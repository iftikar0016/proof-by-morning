import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hashInputs, readMemo, writeMemo } from "../../../src/state/memo.js";
import { useTempDirs } from "../../helpers/tmp.js";

const tempDir = useTempDirs();

describe("hashInputs", () => {
  it("ignores key order at every depth and is sensitive to values and array order", () => {
    const a = hashInputs({ b: 1, a: { y: [1, 2], x: "s" } });
    expect(hashInputs({ a: { x: "s", y: [1, 2] }, b: 1 })).toBe(a);
    expect(hashInputs({ b: 2, a: { y: [1, 2], x: "s" } })).not.toBe(a);
    expect(hashInputs({ b: 1, a: { y: [2, 1], x: "s" } })).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("step memo", () => {
  it("hits when the inputs hash matches", async () => {
    const file = join(tempDir(), "bugs", "gh-1", "reproduce.json");
    const hash = hashInputs({ baseSha: "abc" });
    await writeMemo(file, hash, { passed: true, patch: "diff" });
    expect(await readMemo(file, hash)).toEqual({ passed: true, patch: "diff" });
  });

  it("misses when the inputs changed", async () => {
    const file = join(tempDir(), "reproduce.json");
    await writeMemo(file, hashInputs({ baseSha: "abc" }), { passed: true });
    expect(await readMemo(file, hashInputs({ baseSha: "def" }))).toBeUndefined();
  });

  it("misses when the file does not exist", async () => {
    expect(await readMemo(join(tempDir(), "none.json"), hashInputs(1))).toBeUndefined();
  });

  it("misses on a corrupt or foreign file instead of failing", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "corrupt.json"), '{"inputsHash": "abc", "outp');
    writeFileSync(join(dir, "null.json"), "null");
    expect(await readMemo(join(dir, "corrupt.json"), "abc")).toBeUndefined();
    expect(await readMemo(join(dir, "null.json"), "abc")).toBeUndefined();
  });

  it("returns a stored null output as a hit", async () => {
    const file = join(tempDir(), "n.json");
    await writeMemo(file, "h", null);
    expect(await readMemo(file, "h")).toBeNull();
  });
});
