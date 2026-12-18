import { join } from "node:path";
import { agentStep, defineWorkflow, inputStep, outputStep, ToolRegistry, toolStep, workflowEdge } from "@future-agi/omega-core";
import type { AgentWorkflow, JsonObject, OmegaAgentLike } from "@future-agi/omega-core";
import { z } from "zod";
import { triageInput } from "../agents/input.js";
import type { PbmConfig } from "../config/schema.js";
import type { GitPort } from "../ports/git.js";
import type { GitHubPort } from "../ports/github.js";
import type { SonarPort } from "../ports/sonar.js";
import { openDrafts, withoutOpenDrafts } from "../roles/drafts.js";
import type { LeftOut } from "../roles/drafts.js";
import { finalizeTriage, mentionHints, rankCandidates } from "../roles/triage.js";
import { atomicWriteJson, readJsonIfExists } from "../state/atomic.js";
import { hashCanonical } from "../state/hash.js";
import { readMemo, writeMemo } from "../state/memo.js";
import type { PutLast } from "../roles/triage.js";
import type { BugReport, NightId, TriagedBug } from "../types.js";
import { registerTool } from "./tools.js";
import type { FailureTap } from "./tools.js";

/** The triage graph of SPEC 5.4: workflow id `pbm-triage`, version `1`. */
export const TRIAGE_WORKFLOW_ID = "pbm-triage";
export const TRIAGE_WORKFLOW_VERSION = "1";

/** The agent sees up to this many times `night.maxBugs` candidates, and at most `MOST_CANDIDATES` (SPEC 5.4). */
const CANDIDATE_FACTOR = 3;
const MOST_CANDIDATES = 40;

/** How many candidates are kept: never fewer than the night can work on. */
export function candidateLimit(maxBugs: number): number {
  return Math.max(maxBugs, Math.min(MOST_CANDIDATES, maxBugs * CANDIDATE_FACTOR));
}

const ARGS = { nightId: "{{input.nightId}}" } as const;

export interface TriageDeps {
  readonly nightId: NightId;
  readonly config: PbmConfig;
  /** Absolute path of `.pbm`. */
  readonly stateDir: string;
  readonly github: GitHubPort;
  readonly sonar: SonarPort;
  readonly git: GitPort;
  /** The base commit the night works from; its files are the repository files the ranking looks for. */
  readonly baseSha: string;
}

export function triageDir(stateDir: string, nightId: NightId): string {
  return join(stateDir, "nights", nightId, "triage");
}

export function triageWorkflow(triage: OmegaAgentLike): AgentWorkflow {
  return defineWorkflow({
    id: TRIAGE_WORKFLOW_ID,
    name: "Proof by Morning: triage",
    version: TRIAGE_WORKFLOW_VERSION,
    steps: [
      inputStep("in"),
      toolStep("collect_github", "collect_github", { arguments: { ...ARGS } }),
      toolStep("collect_sonar", "collect_sonar", { arguments: { ...ARGS } }),
      toolStep("candidates", "candidates", { arguments: { ...ARGS } }),
      agentStep("triage_agent", triage, { input: "{{nodes.candidates.content.agentInput}}" }),
      toolStep("finalize", "finalize", { arguments: { ...ARGS, answer: "{{nodes.triage_agent.content}}" } }),
      outputStep("out", { inputFrom: "nodes" }),
    ],
    edges: [
      workflowEdge("in", "collect_github"),
      workflowEdge("collect_github", "collect_sonar"),
      workflowEdge("collect_sonar", "candidates"),
      // No candidates, no model call.
      workflowEdge("candidates", "triage_agent", { condition: { path: "output.content.hasCandidates", equals: true } }),
      workflowEdge("candidates", "finalize", { kind: "fallback" }),
      workflowEdge("triage_agent", "finalize"),
      workflowEdge("finalize", "out"),
    ],
    entryNodeIds: ["in"],
    outputNodeId: "out",
  }).workflow;
}

const reportSchema = z.object({
  key: z.string().regex(/^(gh-[1-9]\d{0,14}|sq-[A-Za-z0-9_-]{1,100})$/),
  source: z.enum(["github", "sonar"]),
  url: z.string(),
  title: z.object({ text: z.string(), untrusted: z.literal(true) }),
  body: z.object({ text: z.string(), untrusted: z.literal(true) }),
  labels: z.array(z.string()),
  createdAt: z.string(),
  sonar: z.object({ rule: z.string(), severity: z.enum(["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"]), file: z.string(), line: z.number().optional() }).optional(),
});
const reportsSchema = z.array(reportSchema);

/** What a collect step is a function of: the night and the source's settings. */
function collectInputs(deps: TriageDeps, step: "collect_github" | "collect_sonar"): unknown {
  return { v: 1, step, nightId: deps.nightId, source: step === "collect_github" ? deps.config.sources.github : deps.config.sources.sonar };
}

/**
 * `collect_github` and `collect_sonar` run once per night: their answers are kept in `triage/<step>.json`, so a restart
 * works on the reports it started with and the model's memo (keyed on the prompt) still fits.
 */
async function collect(deps: TriageDeps, step: "collect_github" | "collect_sonar", fetch: () => Promise<readonly BugReport[]>): Promise<BugReport[]> {
  const file = join(triageDir(deps.stateDir, deps.nightId), `${step}.json`);
  const inputsHash = hashCanonical(collectInputs(deps, step));
  // A memo is a claim: it is used only if it was made for these inputs and is still a list of well-formed reports.
  const memo = await readMemo<unknown>(file, inputsHash);
  const checked = reportsSchema.safeParse(memo);
  if (checked.success) {
    return checked.data as BugReport[];
  }
  const reports = reportsSchema.parse(await fetch());
  await writeMemo(file, inputsHash, reports);
  return reports as BugReport[];
}

/**
 * A fresh read of both sources for a night on watch: nothing is taken from or written to the memos of the first triage, so a bug
 * reported since then is seen.
 */
export async function readSourcesNow(deps: TriageDeps): Promise<BugReport[]> {
  const { github, sonar } = deps.config.sources;
  const fromGithub = github.enabled ? reportsSchema.parse(await deps.github.listOpenIssues({ labels: github.labels, max: github.max })) : [];
  const fromSonar = sonar.enabled && sonar.readIssues ? reportsSchema.parse(await deps.sonar.listOpenIssues({ types: sonar.types, severities: sonar.severities, max: sonar.max })) : [];
  return [...fromGithub, ...fromSonar] as BugReport[];
}

async function collected(deps: TriageDeps): Promise<{ readonly github: BugReport[]; readonly sonar: BugReport[] }> {
  const github = deps.config.sources.github.enabled ? await collect(deps, "collect_github", () => deps.github.listOpenIssues({ labels: deps.config.sources.github.labels, max: deps.config.sources.github.max })) : [];
  const sonarSettings = deps.config.sources.sonar;
  const sonar = sonarSettings.enabled && sonarSettings.readIssues ? await collect(deps, "collect_sonar", () => deps.sonar.listOpenIssues({ types: sonarSettings.types, severities: sonarSettings.severities, max: sonarSettings.max })) : [];
  return { github, sonar };
}

const candidatesFile = (deps: TriageDeps): string => join(triageDir(deps.stateDir, deps.nightId), "candidates.json");
export const finalizeFile = (stateDir: string, nightId: NightId): string => join(triageDir(stateDir, nightId), "finalize.json");

/** The record `finalize` leaves, which the driver reads to write the backlog into the ledger and log what happened. */
export interface FinalizeRecord {
  readonly backlog: readonly TriagedBug[];
  readonly fellBack: boolean;
  readonly reason?: string;
  readonly putLast?: PutLast;
  /** The bugs left out because a draft pull request of ours for them is still open. */
  readonly leftOut?: readonly LeftOut[];
}

function checkNight(deps: TriageDeps, input: JsonObject): void {
  if (input["nightId"] !== deps.nightId) {
    throw new Error(`the step was started for night ${JSON.stringify(input["nightId"])}, but this process runs night ${deps.nightId}`);
  }
}

export function triageTools(deps: TriageDeps, tap?: FailureTap): ToolRegistry {
  const registry = new ToolRegistry();
  registerTool(
    registry,
    {
      name: "collect_github",
      description: "List the open GitHub issues that are bug reports.",
      run: async (input) => {
        checkNight(deps, input);
        const { github } = await collected(deps);
        return { count: github.length };
      },
    },
    tap,
  );
  registerTool(
    registry,
    {
      name: "collect_sonar",
      description: "List the open SonarQube issues that are bugs.",
      run: async (input) => {
        checkNight(deps, input);
        const { sonar } = await collected(deps);
        return { count: sonar.length };
      },
    },
    tap,
  );
  registerTool(
    registry,
    {
      name: "candidates",
      description: "Rank the reports by the deterministic rules; the first 3 x maxBugs (at most 40) go to the triage agent.",
      run: async (input) => {
        checkNight(deps, input);
        const { github, sonar } = await collected(deps);
        const repoFiles = new Set(await deps.git.listFiles(deps.baseSha));
        const drafts = await openDrafts(deps.config, deps.github);
        const ranked = rankCandidates([...github, ...sonar], {
          limit: Number.MAX_SAFE_INTEGER,
          labelWeights: deps.config.triage.labelWeights,
          penaltyLabels: deps.config.triage.penaltyLabels,
          repoFiles,
        });
        // Before the list is cut: a bug with a draft of ours still open takes no place.
        const { kept, leftOut } = withoutOpenDrafts(ranked, drafts);
        const candidates = kept.slice(0, candidateLimit(deps.config.night.maxBugs)).map((bug, index) => ({ ...bug, rank: index + 1 }));
        await atomicWriteJson(candidatesFile(deps), { candidates, leftOut });
        const shown = candidates.slice(0, MOST_CANDIDATES);
        const reports = shown.flatMap((bug) => bug.reports);
        return { count: candidates.length, hasCandidates: candidates.length > 0, agentInput: triageInput(reports, mentionHints(shown)) };
      },
    },
    tap,
  );
  registerTool(
    registry,
    {
      name: "finalize",
      description: "Check the triage agent's answer and apply it within bounds, or keep the deterministic ranking.",
      properties: { answer: { type: ["string", "null"] } },
      run: async (input) => {
        checkNight(deps, input);
        const stored = await readJsonIfExists<{ candidates: TriagedBug[]; leftOut?: LeftOut[] }>(candidatesFile(deps));
        if (stored === undefined || !Array.isArray(stored.candidates)) {
          throw new Error("finalize: there is no list of candidates on disk");
        }
        const answer = typeof input["answer"] === "string" ? input["answer"] : null;
        const result = finalizeTriage(stored.candidates, answer, deps.config.night.maxBugs);
        const record: FinalizeRecord = { backlog: result.backlog, fellBack: result.fellBack, ...(result.reason === undefined ? {} : { reason: result.reason }), ...(result.putLast === undefined ? {} : { putLast: result.putLast }), ...(stored.leftOut === undefined || stored.leftOut.length === 0 ? {} : { leftOut: stored.leftOut }) };
        await atomicWriteJson(finalizeFile(deps.stateDir, deps.nightId), record);
        return { count: record.backlog.length, fellBack: record.fellBack };
      },
    },
    tap,
  );
  return registry;
}
