import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../../../src/cli/commands.js";
import type { Io } from "../../../src/cli/commands.js";

let root: string;
let out: string[];
let err: string[];
const io: Io = { out: (line) => out.push(line), err: (line) => err.push(line) };

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pbm-city-cmd-")));
  out = [];
  err = [];
  writeFileSync(join(root, "pbm.config.json"), JSON.stringify({ target: { repoPath: "clone", github: { owner: "acme", repo: "app" } } }));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function waitForLine(): Promise<string> {
  const until = Date.now() + 3000;
  while (out.length === 0) {
    if (Date.now() > until) {
      throw new Error("no line printed");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return out[0] ?? "";
}

describe("pbm city", () => {
  it("serves until the signal, then exits 0", async () => {
    const controller = new AbortController();
    const done = main(["city", "--config", join(root, "pbm.config.json"), "--port", "0"], {}, io, { signal: controller.signal });
    const line = await waitForLine();
    const url = /http:\/\/127\.0\.0\.1:\d+\//.exec(line)?.[0] ?? "";
    expect(url).not.toBe("");
    expect(line).not.toContain("replay");
    controller.abort();
    expect(await done).toBe(0);
    expect(err).toEqual([]);
  });

  it("replays a night kept in runs, and says so", async () => {
    mkdirSync(join(root, "runs", "kept-1"), { recursive: true });
    writeFileSync(join(root, "runs", "kept-1", "events.jsonl"), `${JSON.stringify({ v: 1, seq: 1, ts: "2026-01-01T00:00:00.000Z", nightId: "kept-1", pid: 1, type: "night.started", data: {} })}\n`);
    const controller = new AbortController();
    controller.abort();
    const code = await main(["city", "--config", join(root, "pbm.config.json"), "--night", "kept-1", "--port", "0", "--replay", "5"], {}, io, { signal: controller.signal });
    expect(code).toBe(0);
    expect(out[0]).toContain("replay of a recorded night");
  });

  it("reports a replay with nothing to play as one line and exit 1", async () => {
    const code = await main(["city", "--config", join(root, "pbm.config.json"), "--night", "absent", "--port", "0", "--replay", "5"], {}, io, { signal: new AbortController().signal });
    expect(code).toBe(1);
    expect(err[0]).toContain("no events.jsonl to replay");
  });
});
