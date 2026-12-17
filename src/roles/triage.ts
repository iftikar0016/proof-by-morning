import { readUnusableMarker } from "../agents/marker.js";
import { parseAgentJson, triageOutputSchema } from "../agents/schemas.js";
import type { TriageOutput } from "../agents/schemas.js";
import { compareCodeUnits } from "../util/compare.js";
import type { BugKey, BugReport, TriagedBug } from "../types.js";

/** How far the agent's severity band may move a bug's score (SPEC 5.4). */
export const SEVERITY_SHIFT: Readonly<Record<"high" | "medium" | "low", number>> = { high: 20, medium: 0, low: -20 };
/** A merged duplicate adds this to the score, at most three times (SPEC 5.4). */
const DUPLICATE_BONUS = 5;
const MAX_DUPLICATE_BONUSES = 3;

/**
 * The deterministic candidates (SPEC 5.4), at most `limit`, ranked 1.. in the order the sources gave them: GitHub first,
 * then SonarQube, a key that appears twice only once. The real ranking rules (merging, labels, severities) are task 11's.
 * The reasons are written here and say nothing taken from a report.
 */
export function rankCandidates(reports: readonly BugReport[], limit: number): TriagedBug[] {
  const seen = new Set<BugKey>();
  const unique: BugReport[] = [];
  for (const report of reports) {
    if (!seen.has(report.key)) {
      seen.add(report.key);
      unique.push(report);
    }
  }
  const kept = unique.slice(0, limit);
  return kept.map((report, index) => ({
    key: report.key,
    members: [report.key],
    title: report.title,
    rank: index + 1,
    score: kept.length - index,
    reasons: [`position ${index + 1} in the ${report.source} list`],
    reports: [report],
  }));
}

export interface TriageResult {
  readonly backlog: readonly TriagedBug[];
  /** True when the agent's answer was not used and the candidates' own ranking stands. */
  readonly fellBack: boolean;
  /** Why it fell back; a fixed phrase, never text from the answer. */
  readonly reason?: string;
}

function ranked(bugs: readonly TriagedBug[], maxBugs: number): TriagedBug[] {
  return bugs
    .map((bug, index) => ({ bug, index }))
    .sort((a, b) => b.bug.score - a.bug.score || a.index - b.index)
    .slice(0, maxBugs)
    .map(({ bug }, position) => ({ ...bug, rank: position + 1 }));
}

/** Groups of keys that are known candidates, joined where they share a key; groups of fewer than two known keys are dropped. */
function mergeGroups(groups: readonly (readonly BugKey[])[], known: ReadonlySet<BugKey>): BugKey[][] {
  const parent = new Map<BugKey, BugKey>();
  const find = (key: BugKey): BugKey => {
    let root = key;
    while (parent.get(root) !== root) {
      root = parent.get(root) ?? root;
    }
    return root;
  };
  for (const group of groups) {
    const keys = [...new Set(group.filter((key) => known.has(key)))];
    for (const key of keys) {
      if (!parent.has(key)) {
        parent.set(key, key);
      }
    }
    const [first, ...rest] = keys;
    if (first !== undefined) {
      for (const other of rest) {
        parent.set(find(other), find(first));
      }
    }
  }
  const joined = new Map<BugKey, BugKey[]>();
  for (const key of parent.keys()) {
    const root = find(key);
    joined.set(root, [...(joined.get(root) ?? []), key]);
  }
  return [...joined.values()].filter((members) => members.length >= 2);
}

/**
 * SPEC 5.4 `finalize`: applies the agent's answer within bounds, or falls back to the candidates as they are. Merges only
 * between keys that are candidates (unknown keys are dropped), a severity band moves a score by at most 20, ranks are
 * recomputed here, and the first `maxBugs` are kept. The agent's notes are never copied anywhere. `answer` is the agent step's
 * text, or null when the agent did not run.
 */
export function finalizeTriage(candidates: readonly TriagedBug[], answer: string | null, maxBugs: number): TriageResult {
  const fallback = (reason: string): TriageResult => ({ backlog: ranked(candidates, maxBugs), fellBack: true, reason });
  if (answer === null) {
    return fallback("the triage agent did not run");
  }
  const marker = readUnusableMarker(answer);
  if (marker !== undefined) {
    return fallback(`the triage agent's answer was unusable (${marker})`);
  }
  const parsed = parseAgentJson(answer, triageOutputSchema);
  if (!parsed.ok) {
    return fallback(`the triage agent's answer was not valid (${parsed.reason})`);
  }
  const output: TriageOutput = parsed.value as TriageOutput;
  const byKey = new Map<BugKey, TriagedBug>(candidates.map((bug) => [bug.key, bug]));
  const merged = new Set<BugKey>();
  const results: TriagedBug[] = [];
  for (const members of mergeGroups(output.duplicates, new Set(byKey.keys()))) {
    const ordered = [...members].sort(compareCodeUnits);
    const canonicalKey = ordered[0];
    const canonical = canonicalKey === undefined ? undefined : byKey.get(canonicalKey);
    if (canonical === undefined) {
      continue;
    }
    const parts = ordered.map((key) => byKey.get(key)).filter((bug): bug is TriagedBug => bug !== undefined);
    for (const key of ordered) {
      merged.add(key);
    }
    const bonus = Math.min(ordered.length - 1, MAX_DUPLICATE_BONUSES) * DUPLICATE_BONUS;
    results.push({
      key: canonical.key,
      members: ordered,
      title: canonical.title,
      rank: 0,
      score: Math.max(...parts.map((bug) => bug.score)) + bonus,
      reasons: [...canonical.reasons, `merged with ${ordered.length - 1} duplicate report(s) found by the triage agent`],
      reports: parts.flatMap((bug) => bug.reports),
    });
  }
  const all = [...candidates.filter((bug) => !merged.has(bug.key)), ...results];
  // Keep the candidates' own order for ties: merged bugs take the place of their first member.
  const position = (bug: TriagedBug): number => Math.min(...bug.members.map((key) => candidates.findIndex((c) => c.key === key)));
  const ordered = [...all].sort((a, b) => position(a) - position(b));
  const shifted = ordered.map((bug) => {
    const band = bug.members.map((key) => output.severity[key]).find((value) => value !== undefined);
    if (band === undefined) {
      return bug;
    }
    return { ...bug, score: bug.score + SEVERITY_SHIFT[band], reasons: [...bug.reasons, `the triage agent put it in the ${band} severity band`] };
  });
  return { backlog: ranked(shifted, maxBugs), fellBack: false };
}
