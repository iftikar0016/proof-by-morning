import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createPbmWorld } from "../helpers/pbm-world.js";
import type { PbmWorld } from "../helpers/pbm-world.js";
import { killIfOurs, waitFor } from "../helpers/procs.js";
import { git } from "../helpers/temp-repo.js";
import { useRealProcessTimeout } from "../helpers/timeouts.js";
import { useTempDirs } from "../helpers/tmp.js";

// scripts/night.sh with `--fake` (task 16b): a pbm run killed by SIGKILL is started again and the night ends with one
// night.resumed; an exit code that means "do not repeat" is not repeated; a signal ends the script and the night cleanly.
useRealProcessTimeout();
const tempDir = useTempDirs();
const NIGHT_SH = fileURLToPath(new URL("../../scripts/night.sh", import.meta.url));
const NIGHT_TIMEOUT_MS = 150_000;
const WAIT_MS = 45_000;
const IDENTITY = { GIT_AUTHOR_NAME: "Dev", GIT_AUTHOR_EMAIL: "dev@example.invalid", GIT_COMMITTER_NAME: "Dev", GIT_COMMITTER_EMAIL: "dev@example.invalid" };

interface Script {
  readonly proc: ChildProcess;
  readonly done: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string }>;
}

const scripts: ChildProcess[] = [];
const worlds: PbmWorld[] = [];

afterEach(() => {
  for (const proc of scripts.splice(0)) {
    if (proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null) {
      killIfOurs(proc.pid, "night.sh");
    }
  }
  for (const world of worlds.splice(0)) {
    for (const call of world.calls()) {
      killIfOurs(call.pid, "fake-tirion.mjs");
    }
  }
});

function newWorld(options: Parameters<typeof createPbmWorld>[1] = {}): PbmWorld {
  const world = createPbmWorld(tempDir(), options);
  worlds.push(world);
  return world;
}

function startScript(world: PbmWorld, extraArgs: readonly string[] = []): Script {
  const proc = spawn(NIGHT_SH, ["--config", world.configPath, "--fake", ...extraArgs], {
    cwd: dirname(world.root), // not the config's folder: its relative paths are the config's, not the caller's
    env: world.envFor({ PBM_NIGHT_RETRY_SECONDS: "1" }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  scripts.push(proc);
  let stdout = "";
  proc.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  proc.stderr.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string }>((resolve, reject) => {
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`night.sh did not finish in 140 s\n${stdout}`));
    }, 140_000);
    proc.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    proc.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout });
    });
  });
  return { proc, done };
}

function lockPid(world: PbmWorld): number | undefined {
  try {
    return (JSON.parse(readFileSync(join(world.stateDir, "lock"), "utf8")) as { pid: number }).pid;
  } catch {
    return undefined;
  }
}

/** Waits until the hanging fake Tirion of the fix is alive and writing. */
async function fixRunning(world: PbmWorld): Promise<number> {
  const fixer = await waitFor(() => world.calls()[1], WAIT_MS, "the second fake-tirion call");
  const heartbeat = join(fixer.cwd, "heartbeat.log");
  await waitFor(() => (existsSync(heartbeat) && statSync(heartbeat).size > 0 ? true : undefined), WAIT_MS, "heartbeat.log");
  const pid = await waitFor(() => lockPid(world), WAIT_MS, "the lock");
  return pid;
}

function stdoutLog(world: PbmWorld): string {
  return readFileSync(join(world.runsDir, world.nightId(), "stdout.log"), "utf8");
}

describe("scripts/night.sh", () => {
  it("starts pbm run again after a SIGKILL: one night.resumed, the night ends, stdout.log holds the output", async () => {
    const world = newWorld({ tirion: "hang-on-fix.json" });
    const script = startScript(world);
    const pbmPid = await fixRunning(world);

    process.kill(pbmPid, "SIGKILL");
    const result = await script.done;

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("starting it again");
    expect(world.events().filter((event) => event.type === "night.resumed")).toHaveLength(1);
    expect(world.events().filter((event) => event.type === "night.started")).toHaveLength(1);
    expect(world.ledger().phase).toBe("done");
    expect(world.ledger().bugs["gh-1"]?.state).toBe("published");
    const log = stdoutLog(world);
    expect(log).toContain("pbm run ended with exit code 137");
    expect(log).toContain("pbm run ended with exit code 0");
    expect(log).toContain("night.sh: pbm run ended with exit code 137; starting it again");
  }, NIGHT_TIMEOUT_MS);

  it("does not start pbm run again after exit 5 (a red baseline)", async () => {
    const world = newWorld({
      prepareRepo: (repo) => {
        writeFileSync(join(repo, "test", "red.test.ts"), 'import { expect, it } from "vitest";\nit("is red", () => {\n  expect(1).toBe(2);\n});\n');
        git(repo, ["add", "-A", "--", "test/red.test.ts"]);
        git(repo, ["commit", "-q", "-m", "add a red test"], IDENTITY);
      },
    });
    const result = await startScript(world).done;

    expect(result.code).toBe(5);
    expect(result.stdout).not.toContain("starting it again");
    expect(world.events().filter((event) => event.type === "night.started")).toHaveLength(1);
    expect(world.events().filter((event) => event.type === "night.resumed")).toHaveLength(0);
    expect(stdoutLog(world)).toContain("pbm run ended with exit code 5");
  }, NIGHT_TIMEOUT_MS);

  it("SIGTERM ends pbm and the script with 130 and starts nothing again; the night can be resumed", async () => {
    const world = newWorld({ tirion: "hang-on-fix.json" });
    const script = startScript(world);
    await fixRunning(world);

    script.proc.kill("SIGTERM");
    const result = await script.done;

    expect(result.code).toBe(130);
    expect(result.stdout).not.toContain("starting it again");
    expect(world.events().filter((event) => event.type === "night.interrupted")).toHaveLength(1);
    expect(existsSync(join(world.stateDir, "lock"))).toBe(false);

    expect((await world.fake()).code).toBe(0);
    expect(world.ledger().bugs["gh-1"]?.state).toBe("published");
  }, NIGHT_TIMEOUT_MS);

  it("refuses unknown options and a missing config without starting anything", async () => {
    const world = newWorld();
    const bad = spawn(NIGHT_SH, ["--nope"], { cwd: world.root, stdio: "ignore" });
    const badCode = await new Promise<number | null>((resolve) => bad.once("close", (code) => resolve(code)));
    expect(badCode).toBe(2);
    const missing = spawn(NIGHT_SH, ["--config", join(world.root, "nothing.json")], { cwd: world.root, stdio: "ignore" });
    const missingCode = await new Promise<number | null>((resolve) => missing.once("close", (code) => resolve(code)));
    expect(missingCode).toBe(1);
    expect(existsSync(join(world.stateDir, "current-night"))).toBe(false);
  }, NIGHT_TIMEOUT_MS);
});
