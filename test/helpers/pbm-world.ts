import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readEvents } from "../../src/log/events.js";
import type { PbmEvent } from "../../src/types.js";
import { FAKE_SCRIPTS, readCalls } from "./fake-tirion.js";
import type { FakeCall } from "./fake-tirion.js";
import { addBareRemote, createTempRepo } from "./temp-repo.js";
import { ROOT_NODE_MODULES, VITEST_MAIN } from "./testbox.js";

export const PBM_CLI = fileURLToPath(new URL("../../dist/cli/pbm.js", import.meta.url));
const AGENT_FIXTURES = fileURLToPath(new URL("../fixtures/agents/", import.meta.url));

/** The answers of a file in `test/fixtures/agents`, ready for `agents`. */
export function agentFixture(name: string): Record<string, AgentAnswer[]> {
  return JSON.parse(readFileSync(join(AGENT_FIXTURES, name), "utf8")) as Record<string, AgentAnswer[]>;
}

/** The behaviours of a script in `test/fixtures/fake-tirion/scripts`. */
export function tirionFixture(name: string): unknown[] {
  return JSON.parse(readFileSync(join(FAKE_SCRIPTS, name), "utf8")) as unknown[];
}

/** A backlog of `count` bug reports about the fixture's cart bug: gh-1, gh-2, ... */
export function cartBacklog(count: number, title = "Cart total ignores the quantity of a discounted item"): { github: unknown[]; sonar: unknown[] } {
  const github = Array.from({ length: count }, (_, index) => ({
    key: `gh-${index + 1}`,
    url: `https://example.invalid/issues/${index + 1}`,
    title: index === 0 ? title : `${title} (${index + 1})`,
    body: "A cart with 3 books at 1000 cents each and 20% off should cost 2400, but total() returns 800.",
    labels: ["bug"],
    createdAt: `2026-12-17T00:00:0${index}Z`,
  }));
  return { github, sonar: [] };
}

export interface RunResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type AgentAnswer = { readonly text: string } | { readonly status: number } | { readonly hangMs: number };

export interface PbmWorldOptions {
  /** Merged over the default config, key by key, to any depth. */
  readonly config?: Record<string, unknown>;
  /** A script of `test/fixtures/fake-tirion/scripts`, or the behaviours themselves. Default `repro-then-fix.json`. */
  readonly tirion?: string | readonly unknown[];
  /** Answers per agent id, over `test/fixtures/agents/default.json`. */
  readonly agents?: Readonly<Record<string, readonly AgentAnswer[]>>;
  /** A backlog file (`{ github: [...], sonar: [...] }`). Default: the fixture's one bug. */
  readonly backlog?: unknown;
  /** Answers of the fake health check. */
  readonly health?: readonly boolean[];
  /** Called with the clone's path before the base commit is taken: for a target that is already broken. */
  readonly prepareRepo?: (repo: string) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function merge(base: Record<string, unknown>, extra: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const current = out[key];
    out[key] = isRecord(current) && isRecord(value) ? merge(current, value) : value;
  }
  return out;
}

export interface PbmWorld {
  readonly root: string;
  readonly repo: string;
  readonly remote: string;
  readonly configPath: string;
  readonly stateDir: string;
  readonly runsDir: string;
  readonly env: Record<string, string>;
  /** `pbm <args>` in `root`, with the world's environment and `extra` on top of it. */
  run(args: readonly string[], extra?: Readonly<Record<string, string>>): Promise<RunResult>;
  /** `pbm run --fake --config <config>` plus `more`. */
  fake(more?: readonly string[], extra?: Readonly<Record<string, string>>): Promise<RunResult>;
  start(args: readonly string[], extra?: Readonly<Record<string, string>>): { readonly proc: ChildProcess; readonly done: Promise<RunResult> };
  nightId(): string;
  events(): PbmEvent[];
  types(): string[];
  ledger(): LedgerOnDisk;
  prs(): { number: number; url: string; branch: string; title: string; body: string; draft: boolean }[];
  calls(): FakeCall[];
  report(): string;
  /** Replaces the answers of the model for the next run. */
  setAgents(agents: Readonly<Record<string, readonly AgentAnswer[]>>): void;
  setTirion(script: string | readonly unknown[]): void;
  /** The environment a run gets: the world's own plus the path of the current fake Tirion script and `extra`. */
  envFor(extra?: Readonly<Record<string, string>>): Record<string, string>;
}

export interface LedgerOnDisk {
  phase: string;
  mode?: string;
  stop?: { reason: string };
  baseSha: string;
  configHash: string;
  backlog: { key: string }[];
  bugs: Record<string, { state: string; reason?: string; attempts: number; pr?: { number: number; url: string }; failures?: { step: string; count: number }; questionPath?: string }>;
  counters: { tirionCalls: number; agentCalls: number; prsOpened: number };
}

/**
 * A folder of its own (with a space in its name) holding a clone of the fixture target with a bare remote, a config, the
 * scripts of the fakes and the state of the nights; and a way to run the built CLI in it as a child process.
 */
export function createPbmWorld(parent: string, options: PbmWorldOptions = {}): PbmWorld {
  const root = realpathSync(parent);
  const dir = join(root, "night shift");
  mkdirSync(dir, { recursive: true });
  const repo = createTempRepo(dir);
  const remote = addBareRemote(repo.path, dir);
  // Dependencies of the target, linked in for the test box as after `npm ci` (they are not part of the commit).
  symlinkSync(ROOT_NODE_MODULES, join(repo.path, "node_modules"));
  options.prepareRepo?.(repo.path);

  // The deadline is 12 hours from now on the wall clock, so that no test depends on the time of day it runs at.
  const later = new Date(Date.now() + 12 * 3_600_000);
  const deadline = `${String(later.getHours()).padStart(2, "0")}:${String(later.getMinutes()).padStart(2, "0")}`;
  const config = merge(
    {
      target: { repoPath: "repo", github: { owner: "someone", repo: "demo" }, testCommand: [process.execPath, VITEST_MAIN, "run"] },
      sandbox: { tests: "local", testTimeoutMinutes: 2 },
      tirion: { timeoutMinutes: 1 },
      night: { deadline, maxHours: 20 },
      paths: { state: ".pbm", runs: "runs" },
    },
    options.config ?? {},
  );
  const configPath = join(dir, "pbm.config.json");
  writeFileSync(configPath, JSON.stringify(config, null, 2));

  const agentsFile = join(dir, "agents.json");
  const tirionFile = join(dir, "tirion.json");
  const backlogFile = join(dir, "backlog.json");
  const healthFile = join(dir, "health.json");
  const defaults = JSON.parse(readFileSync(join(AGENT_FIXTURES, "default.json"), "utf8")) as Record<string, unknown>;
  const world: { tirion: string } = { tirion: "" };

  const setAgents = (agents: Readonly<Record<string, readonly AgentAnswer[]>>): void => {
    writeFileSync(agentsFile, JSON.stringify({ ...defaults, ...agents }));
  };
  const setTirion = (script: string | readonly unknown[]): void => {
    if (typeof script === "string") {
      world.tirion = join(FAKE_SCRIPTS, script);
    } else {
      writeFileSync(tirionFile, JSON.stringify(script));
      world.tirion = tirionFile;
    }
  };
  setAgents(options.agents ?? {});
  setTirion(options.tirion ?? "repro-then-fix.json");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: dir,
    FAKE_AGENT_SCRIPT: agentsFile,
  };
  if (options.backlog !== undefined) {
    writeFileSync(backlogFile, JSON.stringify(options.backlog));
    env["FAKE_BACKLOG"] = backlogFile;
  }
  if (options.health !== undefined) {
    writeFileSync(healthFile, JSON.stringify(options.health));
    env["FAKE_HEALTH_SCRIPT"] = healthFile;
  }

  const stateDir = join(dir, ".pbm");
  const runsDir = join(dir, "runs");
  const start = (args: readonly string[], extra: Readonly<Record<string, string>> = {}): { proc: ChildProcess; done: Promise<RunResult> } => {
    const proc = spawn(process.execPath, [PBM_CLI, ...args], {
      cwd: dir,
      env: { ...env, FAKE_TIRION_SCRIPT: world.tirion, ...extra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    proc.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const done = new Promise<RunResult>((resolve, reject) => {
      // A run that hangs is a failure of the test, and it must not outlive it.
      const timer = setTimeout(() => {
        proc.kill("SIGKILL");
        reject(new Error(`pbm ${args.join(" ")} did not finish in 150 s\n${stdout}${stderr}`));
      }, 150_000);
      proc.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      proc.once("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stdout, stderr });
      });
    });
    return { proc, done };
  };

  const nightId = (): string => readFileSync(join(stateDir, "current-night"), "utf8").trim();
  const ledger = (): LedgerOnDisk => JSON.parse(readFileSync(join(stateDir, "nights", nightId(), "ledger.json"), "utf8")) as LedgerOnDisk;
  const events = (): PbmEvent[] => readEvents(join(runsDir, nightId(), "events.jsonl"));
  const github = join(stateDir, "fake", "github.json");
  const callsFile = join(stateDir, "fake", "tirion-calls.jsonl");
  return {
    root: dir,
    repo: repo.path,
    remote,
    configPath,
    stateDir,
    runsDir,
    env,
    run: (args, extra) => start(args, extra).done,
    fake: (more = [], extra) => start(["run", "--config", configPath, "--fake", ...more], extra).done,
    start,
    nightId,
    events,
    types: () => events().map((event) => event.type),
    ledger,
    prs: () => (existsSync(github) ? (JSON.parse(readFileSync(github, "utf8")) as { prs: ReturnType<PbmWorld["prs"]> }).prs : []),
    calls: () => readCalls(callsFile),
    report: () => readFileSync(join(runsDir, nightId(), "morning-report.md"), "utf8"),
    setAgents,
    setTirion,
    envFor: (extra = {}) => ({ ...env, FAKE_TIRION_SCRIPT: world.tirion, ...extra }),
  };
}
