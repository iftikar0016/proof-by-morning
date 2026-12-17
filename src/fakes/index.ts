// Every port for `--fake` (docs/SPEC.md 8): fake Tirion, a scripted model, a file-backed GitHub and SonarQube, the local test
// box. This file is the one place that decides what a fake run may touch, and it is deliberately small:
//
// - It reads five variables of its own (FAKE_AGENT_SCRIPT, FAKE_TIRION_SCRIPT, FAKE_TIRION_CALLS, FAKE_HEALTH_SCRIPT,
//   FAKE_BACKLOG) and nothing else from the environment. Tirion is started with an empty environment of its own, so no key,
//   token or proxy setting reaches it, and the model is a function in this process: there is no client to point anywhere.
// - `tirion.command` of the config is never used: the command is the fake Tirion of this repository.
// - Nothing here constructs a network client. The one thing that can leave the machine is `git push` of the target clone, so
//   the clone's `origin` must be a folder on this machine, and is checked before anything is written.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GitCli } from "../adapters/git-cli.js";
import { LocalTestBox } from "../adapters/testbox-local.js";
import { OmegaTirionAdapter } from "../adapters/tirion-omega.js";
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
export const FAKE_VARIABLES = ["FAKE_AGENT_SCRIPT", "FAKE_TIRION_SCRIPT", "FAKE_TIRION_CALLS", "FAKE_HEALTH_SCRIPT", "FAKE_BACKLOG"] as const;

/** `remote "origin"` urls of a clone's own config file (`.git/config`). */
function originUrls(repoPath: string): string[] {
  const config = join(repoPath, ".git", "config");
  let text: string;
  try {
    text = readFileSync(config, "utf8");
  } catch {
    return [];
  }
  const urls: string[] = [];
  let inOrigin = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inOrigin = /^\[remote\s+"origin"\]$/.test(line);
    } else if (inOrigin) {
      const match = /^url\s*=\s*(.*)$/.exec(line);
      if (match !== null) {
        urls.push((match[1] ?? "").trim());
      }
    }
  }
  return urls;
}

/**
 * A fake run pushes the proven branch to `origin` of the target clone, and that must stay on this machine: the url has to be
 * the absolute path of a folder. A url with a host, a scheme or a relative path is refused, so a config that points the
 * fake run at a real repository cannot push to it.
 */
export function assertLocalOrigin(repoPath: string): void {
  const urls = originUrls(repoPath);
  if (urls.length !== 1) {
    throw new Error(`--fake needs the target clone ${repoPath} to have one remote named origin that is a folder on this machine`);
  }
  const url = urls[0] ?? "";
  const folder = url.startsWith("/") && !url.includes("::") && existsSync(url) && statSync(url).isDirectory();
  if (!folder) {
    throw new Error("--fake refuses to start: origin of the target clone is not the absolute path of a folder on this machine, so a push could leave it");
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
export function prepareFakePorts(config: PbmConfig, env: NodeJS.ProcessEnv): PortsFactory {
  assertLocalOrigin(config.target.repoPath);
  const backlog = loadFakeBacklog(env["FAKE_BACKLOG"] === undefined || env["FAKE_BACKLOG"] === "" ? DEFAULT_BACKLOG : env["FAKE_BACKLOG"]);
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
    const clock = new VirtualClock();
    const fakeDir = join(request.stateDir, "fake");
    const calls = pathFrom(env, "FAKE_TIRION_CALLS", join(fakeDir, "tirion-calls.jsonl"));
    const dependencies = join(config.target.repoPath, "node_modules");
    const tirion = new OmegaTirionAdapter({
      nightId: request.nightId,
      stateDir: request.stateDir,
      // The command is the fake Tirion whatever the config says.
      config: { tirion: { ...config.tirion, command: FAKE_TIRION_PATH }, outage: config.outage },
      processEnv: {},
      remainingUsd: () => remainingUsd(request.ledger.latest(), config),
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
      git: new GitCli({ repoPath: config.target.repoPath, worktreeRoot: join(request.stateDir, "worktrees") }),
      // The local box whatever `sandbox.tests` says: there is no Docker box yet, and a fake run must not need one.
      testbox: new LocalTestBox({
        command: config.target.testCommand,
        reportDir: join(fakeDir, "reports"),
        scratchDir: join(fakeDir, "scratch"),
        ...(existsSync(dependencies) ? { dependencies: realpathSync(dependencies) } : {}),
        testGlobs: config.target.testGlobs,
      }),
      sonar: new FakeSonar({ issues: backlog.sonar }),
      github: new FakeGitHub(join(fakeDir, "github.json"), backlog.github),
      tirion,
      health,
      model,
      clock,
      dispose: () => tirion.dispose(),
    };
  };
}
