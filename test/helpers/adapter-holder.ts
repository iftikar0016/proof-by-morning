// Child process for the parent-death tests: starts a hanging fake-tirion the way the orchestrator does
// ("guard": through OmegaTirionAdapter and pbm-guard) or the way it must not ("direct": Omega's
// supervisor running the CLI itself), prints "ready" once fake-tirion is running, and then waits to be
// SIGKILLed by the test.
//   adapter-holder <config.json>
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FileSubagentSessionStore, LocalSandbox, SubagentSupervisor, createShellSubagentProfile } from "@future-agi/omega-core";
import { configSchema } from "../../src/config/schema.js";
import { OmegaTirionAdapter } from "../../src/adapters/tirion-omega.js";

interface HolderConfig {
  readonly mode: "guard" | "direct";
  readonly fakeTirion: string;
  readonly script: string;
  readonly calls: string;
  readonly stateDir: string;
  readonly worktree: string;
  readonly home: string;
}

const configPath = process.argv[2];
if (configPath === undefined) {
  throw new Error("usage: adapter-holder <config.json>");
}
const cfg = JSON.parse(readFileSync(configPath, "utf8")) as HolderConfig;
const nightId = "2026-12-18";
const fakeEnv = { FAKE_TIRION_SCRIPT: cfg.script, FAKE_TIRION_CALLS: cfg.calls };

if (cfg.mode === "guard") {
  const base = configSchema.parse({ target: { repoPath: "/unused", github: { owner: "o", repo: "r" } } });
  const adapter = new OmegaTirionAdapter({
    nightId,
    stateDir: cfg.stateDir,
    config: { ...base, tirion: { ...base.tirion, command: cfg.fakeTirion, home: cfg.home } },
    processEnv: {},
    remainingUsd: () => 5,
    extraEnv: fakeEnv,
  });
  adapter
    .run({ role: "fixer", bugKey: "gh-7", attempt: 1, worktree: cfg.worktree, prompt: "hang", timeoutMs: 600_000 })
    .catch(() => undefined);
} else {
  const supervisor = new SubagentSupervisor({
    supervisorId: `pbm-${nightId}`,
    store: new FileSubagentSessionStore(join(cfg.stateDir, "nights", nightId, "subagent-sessions.json")),
  });
  const profile = createShellSubagentProfile({ id: "direct", name: "direct", command: cfg.fakeTirion, args: [], env: fakeEnv, timeoutMs: 600_000 });
  const sandbox = new LocalSandbox({ mode: "local", root: cfg.worktree, inheritEnv: false });
  const session = await supervisor.start({ task: "hang", profile, sandbox });
  supervisor.wait(session.id).catch(() => undefined);
}

const heartbeat = join(cfg.worktree, "heartbeat.log");
while (!existsSync(heartbeat)) {
  await new Promise((resolve) => setTimeout(resolve, 25));
}
console.log("ready");
setInterval(() => undefined, 1000);
