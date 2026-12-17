// Every port for `--fake` (docs/SPEC.md 8): fake Tirion, a scripted model, a file-backed GitHub and SonarQube, the local test
// box. This file is the one place that decides what a fake run may touch, and it is deliberately small:
//
// - It reads five variables of its own (FAKE_AGENT_SCRIPT, FAKE_TIRION_SCRIPT, FAKE_TIRION_CALLS, FAKE_HEALTH_SCRIPT,
//   FAKE_BACKLOG) and nothing else from the environment. Tirion is started with an empty environment of its own, so no key,
//   token or proxy setting reaches it, and the model is a function in this process: there is no client to point anywhere.
// - `tirion.command` of the config is never used: the command is the fake Tirion of this repository.
// - Nothing here constructs a network client. The one thing that can leave the machine is `git push` of the target clone, so
//   the clone's `origin` must be a folder on this machine, and is checked before anything is written.
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GitCli } from "../adapters/git-cli.js";
import { LocalTestBox } from "../adapters/testbox-local.js";
import { guardsDir, OmegaTirionAdapter } from "../adapters/tirion-omega.js";
import { createAgentModel } from "../agents/models.js";
import type { PbmConfig } from "../config/schema.js";
import type { NightPorts, PortsFactory } from "../night/ports.js";
import { remainingUsd } from "../night/caps.js";
import { loadFakeBacklog, DEFAULT_BACKLOG } from "./backlog.js";
import { VirtualClock } from "./clock.js";
import { FakeGitHub } from "./github.js";
import { FakeHealth } from "./health.js";
import { FakeSonar } from "./sonar.js";

export const FAKE_TIRION_PATH = fileURLToPath(new URL("../../test/fixtures/fake-tirion/fake-tirion.mjs", import.meta.url));
export const DEFAULT_TIRION_SCRIPT = fileURLToPath(new URL("../../test/fixtures/fake-tirion/scripts/repro-then-fix.json", import.meta.url));
export const DEFAULT_AGENT_SCRIPT = fileURLToPath(new URL("../../test/fixtures/agents/default.json", import.meta.url));

/** The variables a fake run reads. Everything else in the environment is ignored. */
export const FAKE_VARIABLES = ["FAKE_AGENT_SCRIPT", "FAKE_TIRION_SCRIPT", "FAKE_TIRION_CALLS", "FAKE_HEALTH_SCRIPT", "FAKE_BACKLOG", "FAKE_REAL_CLOCK"] as const;

/**
 * A fake run pushes the proven branch to `origin` of the target clone, and that must stay on this machine. The config file is
 * not parsed here (git has more spellings of it than a parser written for one): git itself is asked, through the hardened
 * runner of `GitCli`, what it would fetch from and push to (`git remote get-url --all`, and with `--push`), and each answer
 * must be exactly one absolute path of an existing folder. `GitCli` asks again before every push (`localRemoteOnly`).
 */
export async function assertLocalOrigin(repoPath: string): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), "pbm-origin-"));
  const refuse = (why: string): never => {
    throw new Error(`--fake refuses to start: ${why}, so a push could leave this machine`);
  };
  try {
    const git = new GitCli({ repoPath, worktreeRoot: scratch, localRemoteOnly: true });
    const urls = await git.remoteUrls();
    if (urls.fetch.length !== 1 || urls.push.length !== 1) {
      refuse(`origin of the target clone has ${urls.fetch.length} fetch url(s) and ${urls.push.length} push url(s), not exactly one of each`);
    }
    for (const url of [...urls.fetch, ...urls.push]) {
      if (!url.startsWith("/") || url.includes("::") || !existsSync(url) || !statSync(url).isDirectory()) {
        refuse("origin of the target clone is not the absolute path of a folder on this machine");
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("--fake refuses")) {
      throw error;
    }
    // No such folder, not a clone, no remote named origin, a config that is refused: all the same answer.
    refuse(`git could not say where origin of the target clone ${repoPath} goes (${error instanceof Error ? error.message.split("\n")[0]?.slice(0, 200) : "unknown error"})`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function pathFrom(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const value = env[name];
  return value === undefined || value === "" ? fallback : value;
}

/**
 * Checks everything a fake run needs, now and before anything is written, and returns the factory that builds its ports
 * once the night is known. Throws a plain `Error` with one readable sentence.
 */
export async function prepareFakePorts(config: PbmConfig, env: NodeJS.ProcessEnv): Promise<PortsFactory> {
  await assertLocalOrigin(config.target.repoPath);
  const backlogPath = env["FAKE_BACKLOG"] === undefined || env["FAKE_BACKLOG"] === "" ? DEFAULT_BACKLOG : env["FAKE_BACKLOG"];
  loadFakeBacklog(backlogPath); // checked now, before anything is written; the ports read it again at each look
  const agentScript = pathFrom(env, "FAKE_AGENT_SCRIPT", DEFAULT_AGENT_SCRIPT);
  const tirionScript = pathFrom(env, "FAKE_TIRION_SCRIPT", DEFAULT_TIRION_SCRIPT);
  if (!existsSync(tirionScript)) {
    throw new Error(`FAKE_TIRION_SCRIPT ${tirionScript} does not exist`);
  }
  const healthFile = env["FAKE_HEALTH_SCRIPT"];
  const health = healthFile === undefined || healthFile === "" ? new FakeHealth() : FakeHealth.fromFile(healthFile);
  // Reads and checks the script now, so a bad one stops the run before it starts.
  const model = createAgentModel(config, "fake", { env: { FAKE_AGENT_SCRIPT: agentScript } });

  return (request): NightPorts => {
    const clock = new VirtualClock(env["FAKE_REAL_CLOCK"] === "1");
    const fakeDir = join(request.stateDir, "fake");
    const calls = pathFrom(env, "FAKE_TIRION_CALLS", join(fakeDir, "tirion-calls.jsonl"));
    const dependencies = join(config.target.repoPath, "node_modules");
    const tirion = new OmegaTirionAdapter({
      nightId: request.nightId,
      stateDir: request.stateDir,
      // The command is the fake Tirion whatever the config says.
      config: { tirion: { ...config.tirion, command: FAKE_TIRION_PATH }, outage: config.outage },
      processEnv: {},
      remainingUsd: (req) => remainingUsd(request.ledger.latest(), config, req.firstTry === undefined ? undefined : String(req.firstTry)),
      extraEnv: { FAKE_TIRION_SCRIPT: tirionScript, FAKE_TIRION_CALLS: calls },
      clock: {
        now: () => clock.now(),
        sleep: async (ms, signal) => {
          try {
            await clock.sleep(ms, signal);
          } catch {
            // aborted: the adapter looks at the signal itself
          }
        },
      },
      redact: request.redact,
      onWaiting: (info) => request.events.append("provider.waiting", { who: "tirion", status: info.status, attempt: info.attempt, delayMs: info.delayMs, waitedMs: info.waitedMs }),
    });
    return {
      mode: "fake",
      git: new GitCli({ repoPath: config.target.repoPath, worktreeRoot: join(request.stateDir, "worktrees"), localRemoteOnly: true }),
      // The local box whatever `sandbox.tests` says: there is no Docker box yet, and a fake run must not need one.
      testbox: new LocalTestBox({
        command: config.target.testCommand,
        reportDir: join(fakeDir, "reports"),
        scratchDir: join(fakeDir, "scratch"),
        ...(existsSync(dependencies) ? { dependencies: realpathSync(dependencies) } : {}),
        testGlobs: config.target.testGlobs,
        pidfileDir: guardsDir(request.stateDir, request.nightId),
      }),
      // The file is read again at each look, so a night on watch sees a backlog that changed during the night.
      sonar: new FakeSonar({ issues: () => loadFakeBacklog(backlogPath).sonar }),
      github: new FakeGitHub(join(fakeDir, "github.json"), () => loadFakeBacklog(backlogPath).github),
      tirion,
      health,
      model,
      clock,
      sweepStaleSessions: async (reason) => (await tirion.sweepStaleSessions(reason)).length,
      dispose: () => tirion.dispose(),
    };
  };
}
