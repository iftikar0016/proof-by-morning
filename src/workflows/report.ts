import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { agentStep, defineWorkflow, inputStep, outputStep, ToolRegistry, toolStep, workflowEdge } from "@future-agi/omega-core";
import type { AgentWorkflow, OmegaAgentLike } from "@future-agi/omega-core";
import { reporterInput } from "../agents/input.js";
import { readUnusableMarker } from "../agents/marker.js";
import { parseAgentJson, reporterOutputSchema } from "../agents/schemas.js";
import type { PbmConfig } from "../config/schema.js";
import type { EventLog } from "../log/events.js";
import { readEvents } from "../log/events.js";
import { buildFacts, factLines, renderQuestion, renderReport, templateQuestion } from "../report/render.js";
import type { ReportFacts } from "../report/render.js";
import { atomicWriteFile } from "../state/atomic.js";
import type { LedgerStore } from "../state/ledger.js";
import type { BugKey, NightId } from "../types.js";
import { registerTool } from "./tools.js";
import type { FailureTap } from "./tools.js";

/** The report graph of SPEC 5.5: workflow id `pbm-report`, version `1`. */
export const REPORT_WORKFLOW_ID = "pbm-report";
export const REPORT_WORKFLOW_VERSION = "1";

const ARGS = { nightId: "{{input.nightId}}" } as const;

export interface ReportDeps {
  readonly nightId: NightId;
  readonly config: PbmConfig;
  readonly ledger: LedgerStore;
  readonly events: EventLog;
  /** Removes secrets from every text written to `runs/`. */
  readonly redact: (text: string) => string;
}

export const nightRunsDir = (config: Pick<PbmConfig, "paths">, nightId: NightId): string => join(config.paths.runs, nightId);
export const eventsFile = (config: Pick<PbmConfig, "paths">, nightId: NightId): string => join(nightRunsDir(config, nightId), "events.jsonl");
export const reportFile = (config: Pick<PbmConfig, "paths">, nightId: NightId): string => join(nightRunsDir(config, nightId), "morning-report.md");

export function reportWorkflow(reporter: OmegaAgentLike): AgentWorkflow {
  return defineWorkflow({
    id: REPORT_WORKFLOW_ID,
    name: "Proof by Morning: morning report",
    version: REPORT_WORKFLOW_VERSION,
    steps: [
      inputStep("in"),
      toolStep("facts", "facts", { arguments: { ...ARGS } }),
      agentStep("reporter_agent", reporter, { input: "{{nodes.facts.content.agentInput}}" }),
      toolStep("render", "render", { arguments: { ...ARGS, answer: "{{nodes.reporter_agent.content}}" } }),
      outputStep("out", { inputFrom: "nodes" }),
    ],
    edges: [workflowEdge("in", "facts"), workflowEdge("facts", "reporter_agent"), workflowEdge("reporter_agent", "render"), workflowEdge("render", "out")],
    entryNodeIds: ["in"],
    outputNodeId: "out",
  }).workflow;
}

/** A fork night (`publish.github`): where the pull requests went and the project that was not written to. */
function forkOf(config: PbmConfig): { readonly fork?: { readonly publish: string; readonly target: string } } {
  const fork = config.publish.github;
  return fork === undefined ? {} : { fork: { publish: `${fork.owner}/${fork.repo}`, target: `${config.target.github.owner}/${config.target.github.repo}` } };
}

async function loadFacts(deps: ReportDeps): Promise<ReportFacts> {
  const ledger = await deps.ledger.load(deps.nightId);
  if (ledger === undefined) {
    throw new Error(`night ${deps.nightId} has no ledger`);
  }
  return buildFacts(ledger, readEvents(eventsFile(deps.config, deps.nightId)), deps.config.paths.state, { sonarDisabled: ledger.mode === "real" && !deps.config.sources.sonar.enabled, testCommand: deps.config.target.testCommand, ...forkOf(deps.config) });
}

/** The reporter's answer as far as it can be used: the summary, and the question bodies by bug key. Anything else is the template. */
function readAnswer(answer: string | null): { readonly summary?: string; readonly questions: ReadonlyMap<string, string> } {
  if (answer === null || readUnusableMarker(answer) !== undefined) {
    return { questions: new Map() };
  }
  const parsed = parseAgentJson(answer, reporterOutputSchema);
  if (!parsed.ok) {
    return { questions: new Map() };
  }
  const questions = new Map<string, string>();
  for (const question of parsed.value.questions) {
    if (!questions.has(question.key)) {
      questions.set(question.key, question.body);
    }
  }
  return { summary: parsed.value.summary, questions };
}

/** Shows the folders of this machine by name, so that no absolute path of it is in the report: the state folder, the target repository, the working folder and the home folder. */
export function withoutLocalPaths(text: string, config: Pick<PbmConfig, "paths" | "target">): string {
  const roots: [string, string][] = [
    [resolve(config.paths.state), "<state>"],
    [resolve(config.target.repoPath), "<repo>"],
    [process.cwd(), "."],
    [homedir(), "~"],
  ];
  let out = text;
  for (const [root, label] of roots.filter(([root]) => root.length > 1).sort((a, b) => b[0].length - a[0].length)) {
    out = out.split(root).join(label);
  }
  return out;
}

async function writeIfChanged(file: string, text: string): Promise<boolean> {
  if (existsSync(file) && readFileSync(file, "utf8") === text) {
    return false;
  }
  await atomicWriteFile(file, text);
  return true;
}

/**
 * Writes `morning-report.md` and the question drafts from the ledger and the events, using the agent's answer where it can be
 * used (`answer`: its text, or null for the fixed template). Rewriting gives the same files. Returns the report's path.
 */
export async function writeReport(deps: ReportDeps, answer: string | null): Promise<string> {
  const facts = await loadFacts(deps);
  const read = readAnswer(answer);
  const dir = nightRunsDir(deps.config, deps.nightId);
  const questionPaths: Record<string, string> = {};
  const drafted: { readonly key: BugKey; readonly path: string; readonly changed: boolean }[] = [];
  for (const { report, reason } of facts.unreproduced) {
    // Only a bug that was not reproduced gets a question, and only the text for that very key is used.
    const fromAgent = read.questions.get(report.key);
    const text = renderQuestion(report.key, fromAgent ?? templateQuestion(reason), fromAgent !== undefined);
    const path = join(dir, "questions", `${report.key}.md`);
    drafted.push({ key: report.key, path, changed: await writeIfChanged(path, deps.redact(text)) });
    questionPaths[report.key] = `questions/${report.key}.md`;
  }
  const file = reportFile(deps.config, deps.nightId);
  await writeIfChanged(file, deps.redact(withoutLocalPaths(renderReport(facts, { ...(read.summary === undefined ? {} : { summary: read.summary }), questionPaths }), deps.config)));
  for (const item of drafted) {
    await deps.ledger.update((ledger) => {
      const entry = ledger.bugs[item.key];
      return entry === undefined || entry.questionPath === item.path ? ledger : { ...ledger, bugs: { ...ledger.bugs, [item.key]: { ...entry, questionPath: item.path } } };
    });
    if (item.changed) {
      deps.events.append("question.drafted", { path: item.path }, { bugKey: item.key });
    }
  }
  return file;
}

export function reportTools(deps: ReportDeps, tap?: FailureTap): ToolRegistry {
  const registry = new ToolRegistry();
  const check = (input: Record<string, unknown>): void => {
    if (input["nightId"] !== deps.nightId) {
      throw new Error(`the step was started for night ${JSON.stringify(input["nightId"])}, but this process runs night ${deps.nightId}`);
    }
  };
  registerTool(
    registry,
    {
      name: "facts",
      description: "Recompute the facts of the night from the ledger and the events.",
      run: async (input) => {
        check(input);
        const facts = await loadFacts(deps);
        return { bugs: facts.bugs.length, agentInput: reporterInput({ lines: factLines(facts), unreproduced: facts.unreproduced.map((item) => item.report) }) };
      },
    },
    tap,
  );
  registerTool(
    registry,
    {
      name: "render",
      description: "Write the morning report and the question drafts.",
      properties: { answer: { type: ["string", "null"] } },
      run: async (input) => {
        check(input);
        const path = await writeReport(deps, typeof input["answer"] === "string" ? input["answer"] : null);
        return { path };
      },
    },
    tap,
  );
  return registry;
}
