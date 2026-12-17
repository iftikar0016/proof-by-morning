import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTail } from "../../../src/city/tail.js";

const dirs: string[] = [];

function setup(): { file: string; lines: string[]; poll: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "pbm-tail-"));
  dirs.push(dir);
  const file = join(dir, "events.jsonl");
  const lines: string[] = [];
  const tail = createTail({ file, onLine: (line) => lines.push(line) });
  return { file, lines, poll: () => tail.poll() };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("tail", () => {
  it("waits for a file that does not exist yet", () => {
    const { file, lines, poll } = setup();
    poll();
    expect(lines).toEqual([]);
    writeFileSync(file, "a\n");
    poll();
    expect(lines).toEqual(["a"]);
  });

  it("emits each appended line once", () => {
    const { file, lines, poll } = setup();
    writeFileSync(file, "one\ntwo\n");
    poll();
    poll();
    appendFileSync(file, "three\n\n");
    poll();
    poll();
    expect(lines).toEqual(["one", "two", "three"]);
  });

  it("holds a partial last line until it is whole", () => {
    const { file, lines, poll } = setup();
    writeFileSync(file, "whole\npart");
    poll();
    expect(lines).toEqual(["whole"]);
    appendFileSync(file, "ial");
    poll();
    expect(lines).toEqual(["whole"]);
    appendFileSync(file, "\n");
    poll();
    expect(lines).toEqual(["whole", "partial"]);
  });

  it("handles a multi-byte character cut in two", () => {
    const { file, lines, poll } = setup();
    const bytes = Buffer.from("café ☃\n");
    const cut = bytes.indexOf(0xe2) + 1;
    writeFileSync(file, bytes.subarray(0, cut));
    poll();
    appendFileSync(file, bytes.subarray(cut));
    poll();
    expect(lines).toEqual(["café ☃"]);
  });

  it("reads again from the start when the file got shorter", () => {
    const { file, lines, poll } = setup();
    writeFileSync(file, "first line\nsecond line\n");
    poll();
    writeFileSync(file, "new\n");
    poll();
    expect(lines).toEqual(["first line", "second line", "new"]);
  });

  it("follows by a timer once started, and stops", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pbm-tail-"));
    dirs.push(dir);
    const file = join(dir, "e.jsonl");
    const lines: string[] = [];
    const tail = createTail({ file, onLine: (line) => lines.push(line), intervalMs: 10 });
    tail.start();
    tail.start();
    writeFileSync(file, "x\n");
    await new Promise((resolve) => setTimeout(resolve, 80));
    tail.stop();
    tail.stop();
    expect(lines).toEqual(["x"]);
    appendFileSync(file, "y\n");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lines).toEqual(["x"]);
  });
});
