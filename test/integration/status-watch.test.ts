import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../src/cli/commands.js";
import type { Io } from "../../src/cli/commands.js";
import { killsSurvived, screenLines } from "../../src/cli/watch.js";
import type { Ledger } from "../../src/types.js";
import { createPbmWorld } from "../helpers/pbm-world.js";
import type { PbmWorld } from "../helpers/pbm-world.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";
import { useTempDirs } from "../helpers/tmp.js";

// `pbm status --watch` (task 16b): one screen, drawn again until the night is over or the signal aborts; without a terminal, once.
useRealProcessTimeout();
const tempDir = useTempDirs();
const CLEAR = "\u001b[H\u001b[2J";
const NIGHT_TIMEOUT_MS = 120_000;

function capture(onLine?: (lines: string[]) => void): { io: Io; out: string[] } {
  const out: string[] = [];
  return {
    io: {
      out: (line) => {
        out.push(line);
        onLine?.(out);
      },
      err: (line) => out.push(line),
    },
    out,
  };
}

async function finishedNight(): Promise<PbmWorld> {
  const world = createPbmWorld(tempDir());
  expect((await world.fake()).code).toBe(0);
  return world;
}

function setPhase(world: PbmWorld, phase: string): void {
  const file = join(world.stateDir, "nights", world.nightId(), "ledger.json");
  const ledger = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...ledger, phase }));
}

const args = (world: PbmWorld): string[] => ["status", "--watch", "--config", world.configPath];

describe("pbm status --watch", () => {
  it("without a terminal prints the screen once, with no escape codes", async () => {
    const world = await finishedNight();
    const { io, out } = capture();

    const code = await main(args(world), {}, io, { watchIntervalMs: 5 });

    expect(code).toBe(0);
    const text = out.join("\n");
    expect(text).not.toContain("\u001b");
    expect(text).toContain("FAKE RUN");
    expect(text).toContain("phase: the night is over");
    expect(text).toContain("time left: none: the night is over");
    expect(text).toMatch(/spend: \$\d+\.\d\d of \$15/);
    expect(text).toContain("kills survived: 0");
    expect(text).toMatch(/gh-1 .*the fix is proven and a draft PR is open/);
    expect(text).toContain("last 5 log lines:");
    const logLines = out.slice(out.indexOf("last 5 log lines:") + 1).filter((line) => line.startsWith("  "));
    expect(logLines.length).toBeGreaterThan(0);
    expect(logLines.length).toBeLessThanOrEqual(5);
  }, NIGHT_TIMEOUT_MS);

  it("on a terminal draws again until the night is over", async () => {
    const world = await finishedNight();
    setPhase(world, "bugs");
    let finished = false;
    const { io, out } = capture((lines) => {
      if (!finished && lines.filter((line) => line.startsWith(CLEAR)).length === 1 && lines.some((line) => line.includes("working through the bugs"))) {
        finished = true;
        setPhase(world, "done");
      }
    });

    const code = await main(args(world), {}, io, { tty: true, watchIntervalMs: 20 });

    expect(code).toBe(0);
    const screens = out.filter((line) => line.startsWith(CLEAR));
    expect(screens).toHaveLength(2);
    expect(out.join("\n")).toContain("phase: the night is over");
  }, NIGHT_TIMEOUT_MS);

  it("on a terminal ends with 0 when the signal aborts, while the night is still on", async () => {
    const world = await finishedNight();
    setPhase(world, "bugs");
    const controller = new AbortController();
    const { io, out } = capture((lines) => {
      if (lines.filter((line) => line.startsWith(CLEAR)).length >= 2) {
        controller.abort();
      }
    });

    const code = await main(args(world), {}, io, { tty: true, watchIntervalMs: 10, signal: controller.signal });

    expect(code).toBe(0);
    expect(out.join("\n")).toContain("phase: working through the bugs");
  }, NIGHT_TIMEOUT_MS);

  it("says so when no night has been started", async () => {
    const world = createPbmWorld(tempDir());
    const controller = new AbortController();
    const { io, out } = capture(() => controller.abort());
    expect(await main(args(world), {}, io, { tty: true, signal: controller.signal })).toBe(0);
    expect(out.join("\n")).toContain("no night has been started");
  });

  it("counts the kills a night survived and names the time left", async () => {
    const world = await finishedNight();
    const ledger = JSON.parse(readFileSync(join(world.stateDir, "nights", world.nightId(), "ledger.json"), "utf8")) as Ledger;
    const now = Date.parse(ledger.startedAt) + 3_600_000;
    const running: Ledger = {
      ...ledger,
      phase: "bugs",
      deadlineAt: new Date(now + 2 * 3_600_000 + 5 * 60_000).toISOString(),
      processes: [
        { pid: 1, startedAt: ledger.startedAt, endedAt: ledger.startedAt, endReason: "no end was recorded: it was killed or the machine stopped; found by process 2 at x" },
        { pid: 2, startedAt: ledger.startedAt, endedAt: ledger.startedAt, endReason: "interrupted" },
        { pid: 3, startedAt: ledger.startedAt },
      ],
    };
    expect(killsSurvived(running)).toBe(1);
    const text = screenLines(running, { night: { ...world_night(), maxHours: 8 }, spend: { maxUsdPerNight: 15 } }, now, []).join("\n");
    expect(text).toContain("time left: 2 h 5 min");
    expect(text).toContain("kills survived: 1");
    expect(text).toContain("(nothing yet)");
    const late = screenLines(running, { night: { ...world_night(), maxHours: 1 }, spend: { maxUsdPerNight: 15 } }, now + 1, []).join("\n");
    expect(late).toContain("time left: none: no new bug starts any more");
  }, NIGHT_TIMEOUT_MS);
});

function world_night(): Parameters<typeof screenLines>[1]["night"] {
  return { maxBugs: 12, maxFixAttempts: 3, maxDraftPrs: 5, deadline: "06:30", maxHours: 8, maxMinutesPerBug: 45, watch: false, secondPass: true, watchMinutes: 20 };
}
