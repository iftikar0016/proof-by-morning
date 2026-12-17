import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { atomicWriteFile, atomicWriteJson, readJsonIfExists } from "../../../src/state/atomic.js";
import { startChild } from "../../helpers/child.js";
import { useTempDirs } from "../../helpers/tmp.js";

const tempDir = useTempDirs();

interface Big {
  generation: number;
  items: number[];
}

function isConsistent(value: Big): boolean {
  return value.items.every((item) => item === value.generation);
}

describe("atomicWriteJson and readJsonIfExists", () => {
  it("round-trips a value and creates parent directories", async () => {
    const path = join(tempDir(), "a", "b", "file.json");
    await atomicWriteJson(path, { x: [1, 2, 3] });
    expect(await readJsonIfExists(path)).toEqual({ x: [1, 2, 3] });
  });

  it("writes arbitrary bytes exactly, creating parent directories and leaving no temp file", async () => {
    const dir = tempDir();
    const bytes = Uint8Array.from([0, 255, 10, 13, 0, 128, 7]);
    await atomicWriteFile(join(dir, "p", "x.bin"), bytes);
    expect([...readFileSync(join(dir, "p", "x.bin"))]).toEqual([...bytes]);
    expect(readdirSync(join(dir, "p"))).toEqual(["x.bin"]);
  });

  it("leaves no temp file behind after a write", async () => {
    const dir = tempDir();
    await atomicWriteJson(join(dir, "file.json"), { ok: true });
    expect(readdirSync(dir)).toEqual(["file.json"]);
  });

  it("returns undefined for a missing file and applies parse otherwise", async () => {
    const dir = tempDir();
    expect(await readJsonIfExists(join(dir, "none.json"))).toBeUndefined();
    await atomicWriteJson(join(dir, "n.json"), { n: 2 });
    expect(await readJsonIfExists(join(dir, "n.json"), (raw) => (raw as { n: number }).n)).toBe(2);
  });

  it("throws on a file that exists but is not JSON, and on other read errors", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "bad.json"), "{ not json");
    await expect(readJsonIfExists(join(dir, "bad.json"))).rejects.toThrow(SyntaxError);
    mkdirSync(join(dir, "adir"));
    await expect(readJsonIfExists(join(dir, "adir"))).rejects.toThrow(/EISDIR/);
  });

  it("a reader never sees partial content while a large value is rewritten", async () => {
    const path = join(tempDir(), "big.json");
    const make = (generation: number): Big => ({
      generation,
      items: new Array<number>(100_000).fill(generation),
    });
    await atomicWriteJson(path, make(0));
    let done = false;
    const writer = (async () => {
      for (let generation = 1; generation <= 40; generation++) {
        await atomicWriteJson(path, make(generation));
      }
      done = true;
    })();
    let reads = 0;
    while (!done) {
      const value = await readJsonIfExists<Big>(path);
      expect(value).toBeDefined();
      expect(isConsistent(value as Big)).toBe(true);
      reads++;
    }
    await writer;
    expect(reads).toBeGreaterThan(0);
    expect((await readJsonIfExists<Big>(path))?.generation).toBe(40);
  });

  it("queues concurrent writes to one path; the last one wins", async () => {
    const path = join(tempDir(), "q.json");
    await Promise.all(Array.from({ length: 25 }, (_, n) => atomicWriteJson(path, { n })));
    expect(await readJsonIfExists(path)).toEqual({ n: 24 });
  });

  it("keeps going after a failed write to the same path", async () => {
    const dir = tempDir();
    const blocked = join(dir, "file");
    writeFileSync(blocked, "x");
    const path = join(blocked, "inside.json"); // parent is a file: mkdir fails
    const first = atomicWriteJson(path, 1);
    const second = atomicWriteJson(path, 2);
    await expect(first).rejects.toThrow();
    await expect(second).rejects.toThrow();
    await atomicWriteJson(join(dir, "ok.json"), 3);
    expect(await readJsonIfExists(join(dir, "ok.json"))).toBe(3);
  });

  it("ignores a leftover half-written temp file, and a later write replaces it", async () => {
    const dir = tempDir();
    const path = join(dir, "state.json");
    await atomicWriteJson(path, { generation: 1 });
    writeFileSync(`${path}.tmp-99999`, '{"generation": 2, "items": [2, 2,');
    expect(await readJsonIfExists(path)).toEqual({ generation: 1 });
    // A crash of our own pid leaves a temp file under our pid; the next write must overwrite it.
    writeFileSync(`${path}.tmp-${process.pid}`, '{"generation": 3, "ite');
    await atomicWriteJson(path, { generation: 4 });
    expect(await readJsonIfExists(path)).toEqual({ generation: 4 });
  });

  it("survives a writer process killed with SIGKILL in the middle of writes", async () => {
    const path = join(tempDir(), "crash.json");
    for (let round = 0; round < 5; round++) {
      const child = await startChild("./atomic-writer.ts", [path]);
      await new Promise((resolve) => setTimeout(resolve, 20 + round * 37));
      await child.kill();
      const value = await readJsonIfExists<Big>(path);
      expect(value).toBeDefined();
      expect(value?.items).toHaveLength(400_000);
      expect(isConsistent(value as Big)).toBe(true);
    }
    // Whatever temp file the killed writers left is not the state file.
    const leftovers = readdirSync(join(path, "..")).filter((name) => name.includes(".tmp-"));
    for (const name of leftovers) {
      expect(name.startsWith("crash.json.tmp-")).toBe(true);
    }
  }, 60_000);
});
