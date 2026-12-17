import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProviderRegistry } from "@future-agi/omega-core";
import type { AgentWorkflowRunOutput, AgentWorkflowStreamEvent, ModelProvider } from "@future-agi/omega-core";
import { GitCli } from "../../src/adapters/git-cli.js";
import { OmegaTirionAdapter } from "../../src/adapters/tirion-omega.js";
import { attemptOfInput } from "../../src/agents/input.js";
import { inputTextOf, MeteredMemoProvider } from "../../src/agents/provider.js";
import { reviewerAgent } from "../../src/agents/specs.js";
import { configSchema } from "../../src/config/schema.js";
import type { PbmConfig } from "../../src/config/schema.js";
import { FakeGitHub } from "../../src/fakes/github.js";
import { FakeSonar } from "../../src/fakes/sonar.js";
import { EventLog, readEvents } from "../../src/log/events.js";
import type { GitHubPort } from "../../src/ports/github.js";
import type { SonarPort } from "../../src/ports/sonar.js";
import type { GitPort } from "../../src/ports/git.js";
import type { TestBoxPort, TestRun } from "../../src/ports/testbox.js";
import type { TirionPort } from "../../src/ports/tirion.js";
import type { BugDeps } from "../../src/roles/context.js";
import { LedgerStore } from "../../src/state/ledger.js";
import type { BugReport, Ledger, PbmEvent } from "../../src/types.js";
import { bugTools, bugWorkflow, BUG_WORKFLOW_ID, BUG_WORKFLOW_VERSION } from "../../src/workflows/bug.js";
import { createRunner, runOrResume } from "../../src/workflows/runner.js";
import type { RunOutcome } from "../../src/workflows/runner.js";
import { answer, reviewJson, StubInner } from "./agent-provider.js";
import type { Step } from "./agent-provider.js";
import { FAKE_TIRION } from "./fake-tirion.js";
import { addBareRemote, createTempRepo } from "./temp-repo.js";
import { boxFolders, vitestBox } from "./testbox.js";

export const NIGHT = "2026-12-18";
export const KEY = "gh-1";
export const TEST_FILE = "test/cart-discount.test.ts";
const STARTED = "2026-12-18T22:00:00.000Z";

export const REPORT: BugReport = {
  key: KEY,
  source: "github",
  url: "https://example.invalid/issues/1",
  title: { text: "cart total ignores quantity @maintainer `x`", untrusted: true },
  body: { text: "3 x 1000 with 20% off should be 2400", untrusted: true },
  labels: ["bug"],
  createdAt: "2026-12-17T00:00:00Z",
};

/** A test box that does not start Vitest: it tells the cart fixture's good fix from a bad one by reading the worktree. */
export function fakeBox(baseline: TestRun): TestBoxPort {
  const name = "total with a discount multiplies a discounted item by its quantity";
  return {
    run: (worktree, opts) => {
      if (!existsSync(join(worktree, TEST_FILE))) {
        return Promise.resolve(baseline);
      }
      const good = readFileSync(join(worktree, "src/cart.ts"), "utf8").includes("item.price * item.quantity * (100 - item.discountPercent)");
      const added = good
        ? { file: TEST_FILE, name, status: "passed" as const }
        : { file: TEST_FILE, name, status: "failed" as const, failure: { kind: "assertion" as const, message: "AssertionError: expected 800 to be 2400" } };
      const tests = opts.only === undefined ? [...baseline.tests, added] : [added];
      const files = opts.only === undefined ? [...baseline.files, { file: TEST_FILE }] : [{ file: TEST_FILE }];
      const ok = tests.every((t) => t.status !== "failed");
      return Promise.resolve({ ok, timedOut: false, files, tests, exitCode: ok ? 0 : 1 });
    },
  };
}

export interface WorldOptions {
  readonly config?: Record<string, unknown>;
  /** Scripted behaviours for fake-tirion; written once, when the world is created. */
  readonly behaviours?: readonly unknown[];
  /** The reviewer's answers; default: no veto for the attempt in the input. */
  readonly review?: Step[];
  readonly box?: "real" | "fake";
  /** The dependency folder the adapter copies into the worktree of a call. */
  readonly dependencies?: string;
  readonly wrapGit?: (git: GitPort) => GitPort;
  readonly wrapBox?: (box: TestBoxPort) => TestBoxPort;
  readonly wrapGitHub?: (github: GitHubPort) => GitHubPort;
  readonly wrapTirion?: (tirion: TirionPort) => TirionPort;
  readonly wrapSonar?: (sonar: SonarPort) => SonarPort;
  /** What the steps are given as the cached baseline run; called every time one is asked for. */
  readonly baselineOf?: (real: TestRun) => TestRun;
  readonly wrapReview?: (inner: StubInner) => void;
  readonly onEvent?: (event: AgentWorkflowStreamEvent) => void;
}

export interface World {
  readonly root: string;
  readonly stateDir: string;
  readonly config: PbmConfig;
  readonly deps: BugDeps;
  readonly ledger: LedgerStore;
  readonly github: FakeGitHub;
  readonly sonar: FakeSonar;
  readonly tirion: OmegaTirionAdapter;
  readonly reviewer: StubInner;
  readonly calls: string;
  readonly checkpointFile: string;
  readonly bugDir: string;
  readonly repo: string;
  readonly remote: string;
  readonly base: string;
  baseline(): TestRun;
  readLedger(): Promise<Ledger>;
  events(): PbmEvent[];
  tirionCalls(): { prompt: string | null; argv: readonly string[] }[];
  dispose(): void;
  run(signal?: AbortSignal): Promise<RunOutcome>;
  /** The workflow, runner pieces and the provider, for tests that drive the runner themselves. */
  provider: ModelProvider;
}

function configFor(root: string, extra: Record<string, unknown>): PbmConfig {
  const { tirion, ...rest } = extra;
  return configSchema.parse({
    target: { repoPath: join(root, "repo"), github: { owner: "o", repo: "r" } },
    tirion: { command: FAKE_TIRION, home: join(root, "tirion-home"), timeoutMinutes: 1, ...(tirion as object | undefined) },
    sandbox: { tests: "local", testTimeoutMinutes: 2 },
    ...rest,
  });
}

/** Creates the folders of a night for bug gh-1: the fixture clone, a bare remote, the ledger, the baseline. Parent process only. */
export async function createWorld(root: string, behaviours: readonly unknown[], baseline: TestRun): Promise<void> {
  const real = realpathSync(root);
  const repo = createTempRepo(real);
  addBareRemote(repo.path, real);
  writeFileSync(join(real, "script.json"), JSON.stringify(behaviours));
  const stateDir = join(real, "state");
  const ledger = new LedgerStore(stateDir);
  const initial: Ledger = {
    version: 1,
    nightId: NIGHT,
    configHash: "h",
    baseSha: repo.sha,
    phase: "bugs",
    startedAt: STARTED,
    deadlineAt: "2026-12-19T06:30:00.000Z",
    backlog: [{ key: KEY, members: [KEY], title: REPORT.title, rank: 1, score: 1, reasons: [], reports: [REPORT] }],
    bugs: { [KEY]: { key: KEY, state: "queued", attempts: 0, vetoes: 0, updatedAt: STARTED } },
    counters: { tirionCalls: 0, agentCalls: 0, agentRequests: 0, prsOpened: 0, spendUsd: { agents: 0, tirion: 0, tirionUnmeasuredCalls: 0 } },
    processes: [],
  };
  await ledger.create(initial);
  writeFileSync(join(real, "baseline.json"), JSON.stringify(baseline));
}

/** The fixture's suite at its base commit, run once with the real Vitest box and reused by every world. */
export async function realBaseline(scratch: string): Promise<TestRun> {
  const real = realpathSync(scratch);
  const repo = createTempRepo(real);
  const git = new GitCli({ repoPath: repo.path, worktreeRoot: join(real, "worktrees") });
  const path = join(real, "worktrees", "baseline");
  await git.freshWorktree(path, repo.sha);
  mkdirSync(join(real, "box"), { recursive: true });
  const box = vitestBox(boxFolders(join(real, "box")), { testGlobs: configFor(real, {}).target.testGlobs });
  return box.run(path, { timeoutMs: 120_000 });
}

/** Opens the world a `createWorld` made, in this process: new adapter, new provider, new event log, same files. */
export async function openWorld(root: string, options: WorldOptions = {}): Promise<World> {
  const real = realpathSync(root);
  const stateDir = join(real, "state");
  const repo = join(real, "repo");
  const config = configFor(real, options.config ?? {});
  const baseline = JSON.parse(readFileSync(join(real, "baseline.json"), "utf8")) as TestRun;
  const ledger = new LedgerStore(stateDir);
  const loaded = await ledger.load(NIGHT);
  if (loaded === undefined) {
    throw new Error("no ledger in the world");
  }
  const events = EventLog.open(join(stateDir, "nights", NIGHT, "events.jsonl"), { nightId: NIGHT });
  const git = new GitCli({ repoPath: repo, worktreeRoot: join(stateDir, "worktrees") });
  mkdirSync(join(real, "box"), { recursive: true });
  const box = (options.box ?? "fake") === "real" ? vitestBox(boxFolders(join(real, "box")), { testGlobs: config.target.testGlobs }) : fakeBox(baseline);
  const calls = join(real, "calls.jsonl");
  const tirion = new OmegaTirionAdapter({
    nightId: NIGHT,
    stateDir,
    config,
    processEnv: {},
    remainingUsd: () => 5,
    extraEnv: { FAKE_TIRION_SCRIPT: join(real, "script.json"), FAKE_TIRION_CALLS: calls },
    backstopMs: 20_000,
    ...(options.dependencies === undefined ? {} : { dependencies: options.dependencies }),
  });
  const github = new FakeGitHub(join(real, "github.json"));
  const sonar = new FakeSonar();
  const reviewer = new StubInner(
    options.review ?? [
      (request) => answer(reviewJson(attemptOfInput(inputTextOf(request)) ?? 0)),
    ],
  );
  options.wrapReview?.(reviewer);
  // Time moves only when something sleeps (an outage wait), so an outage uses up its budget at once.
  let time = Date.parse("2026-12-18T22:30:00.000Z");
  const clock = { now: () => new Date(time) };
  const provider = new MeteredMemoProvider({
    inner: reviewer,
    id: "stub",
    ledger,
    events,
    memoDir: join(stateDir, "nights", NIGHT, "model-memo"),
    config,
    clock: {
      now: () => time,
      sleep: (ms) => {
        time += ms;
        return Promise.resolve();
      },
    },
  });
  const deps: BugDeps = {
    nightId: NIGHT,
    config,
    stateDir,
    ledger,
    events,
    clock,
    git: options.wrapGit === undefined ? git : options.wrapGit(git),
    testbox: options.wrapBox === undefined ? box : options.wrapBox(box),
    sonar: options.wrapSonar === undefined ? sonar : options.wrapSonar(sonar),
    tirion: options.wrapTirion === undefined ? tirion : options.wrapTirion(tirion),
    github: options.wrapGitHub === undefined ? github : options.wrapGitHub(github),
    baseline: () => Promise.resolve(options.baselineOf === undefined ? baseline : options.baselineOf(baseline)),
  };
  const bugDir = join(stateDir, "nights", NIGHT, "bugs", KEY);
  const checkpointFile = join(bugDir, "checkpoint.json");
  const reviewerAgentInstance = reviewerAgent("stub");
  const workflow = bugWorkflow(config.night.maxFixAttempts, reviewerAgentInstance.spec);
  return {
    root: real,
    stateDir,
    config,
    deps,
    ledger,
    github,
    sonar,
    tirion,
    reviewer,
    calls,
    checkpointFile,
    bugDir,
    repo,
    remote: join(real, "remote.git"),
    base: loaded.baseSha,
    provider,
    baseline: () => baseline,
    readLedger: async () => {
      const fresh = new LedgerStore(stateDir);
      const l = await fresh.load(NIGHT);
      if (l === undefined) {
        throw new Error("no ledger");
      }
      return l;
    },
    events: () => readEvents(join(stateDir, "nights", NIGHT, "events.jsonl")),
    tirionCalls: () =>
      existsSync(calls)
        ? readFileSync(calls, "utf8")
            .split("\n")
            .filter((l) => l !== "")
            .map((l) => JSON.parse(l) as { prompt: string | null; argv: readonly string[] })
        : [],
    dispose: () => tirion.dispose(),
    run: async (signal) => {
      mkdirSync(bugDir, { recursive: true });
      const runner = createRunner({
        workflowId: BUG_WORKFLOW_ID,
        workflowVersion: BUG_WORKFLOW_VERSION,
        checkpointFile,
        tools: bugTools(deps),
        agents: [reviewerAgentInstance.spec],
        providers: new ProviderRegistry().register(provider),
        traceFile: join(bugDir, "trace.json"),
        ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
      });
      return runOrResume(runner, workflow, { nightId: NIGHT, bugKey: KEY }, checkpointFile, { workflowVersion: BUG_WORKFLOW_VERSION, ...(signal === undefined ? {} : { signal }) });
    },
  };
}

/** The `state` of the last terminal step that succeeded (SPEC 5.3), or undefined. */
export function terminalState(out: AgentWorkflowRunOutput): string | undefined {
  for (const step of [...out.steps].reverse()) {
    if (step.status === "succeeded" && ["publish", "question", "dispute", "unreviewed", "giveup"].includes(step.nodeId)) {
      return ((step.output as { content?: { state?: string } } | undefined)?.content?.state);
    }
  }
  return undefined;
}
