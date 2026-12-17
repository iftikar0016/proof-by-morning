import { readUnusableMarker } from "../agents/marker.js";
import { parseAgentJson, triageOutputSchema } from "../agents/schemas.js";
import type { TriageOutput } from "../agents/schemas.js";
import { compareCodeUnits } from "../util/compare.js";
import type { BugKey, BugReport, SonarSeverity, TriagedBug } from "../types.js";
import { codeItems, duplicateReferenceTokens, hasActualAndExpected, hasCodeOrStack, labelForm, looksLikeRequest, pathsNamed, referenceTokens, sharesItem, similarWords, wordSet } from "./report-text.js";

/** How far the agent's severity band may move a bug's score (SPEC 5.4). */
export const SEVERITY_SHIFT: Readonly<Record<"high" | "medium" | "low", number>> = { high: 20, medium: 0, low: -20 };
/** The points of each score term (SPEC 5.4). Every one is a rule of the ranking, never a finding about a report. */
export const SEVERITY_POINTS: Readonly<Record<SonarSeverity, number>> = { BLOCKER: 50, CRITICAL: 40, MAJOR: 25, MINOR: 10, INFO: 0 };
const CODE_OR_STACK_POINTS = 15;
const REPO_FILE_POINTS = 10;
const PENALTY_POINTS = -20;
const ACTUAL_EXPECTED_POINTS = 10;
const REQUEST_TITLE_POINTS = -15;
const DUPLICATE_POINTS = 5;
const MAX_DUPLICATE_POINTS = 15;

/** The bonus for the reports merged into one bug: 5 for each further report, at most 15 (SPEC 5.4). */
export function duplicateBonus(reports: number): number {
  return Math.min(Math.max(reports - 1, 0) * DUPLICATE_POINTS, MAX_DUPLICATE_POINTS);
}

export interface RankOptions {
  /** At most this many bugs are returned. */
  readonly limit: number;
  /** Points for each label, matched without case. */
  readonly labelWeights: Readonly<Record<string, number>>;
  /** Labels that cost a penalty, once, matched without case. */
  readonly penaltyLabels: readonly string[];
  /** The files of the target repository at the base commit. */
  readonly repoFiles: ReadonlySet<string>;
}

/** What the rules need from one report, computed once. */
interface Analysis {
  readonly report: BugReport;
  readonly titleWords: ReadonlySet<string>;
  readonly codeItems: ReadonlySet<string>;
  /** The words of a GitHub body that could name a report, in the order they appear. */
  readonly references: readonly string[];
  /** The words that name a report right after a duplicate phrase ("duplicate of", "same as", ...). */
  readonly saidDuplicates: readonly string[];
  readonly isDuplicateLabelled: boolean;
  readonly points: number;
  readonly reasons: readonly string[];
}

function analyse(report: BugReport, options: RankOptions, weights: ReadonlyMap<string, number>, penalties: ReadonlySet<string>): Analysis {
  const title = report.title.text;
  const body = report.body.text;
  const reasons: string[] = [];
  let points = 0;
  const add = (value: number, reason: string): void => {
    if (value !== 0) {
      points += value;
      reasons.push(`${reason} (${value > 0 ? `+${value}` : String(value)})`);
    }
  };
  if (report.sonar !== undefined) {
    add(SEVERITY_POINTS[report.sonar.severity], `SonarQube severity ${report.sonar.severity}`);
  }
  const labels = new Set(report.labels.map(labelForm));
  let weight = 0;
  for (const label of labels) {
    weight += weights.get(label) ?? 0;
  }
  add(weight, "label weight");
  if (hasCodeOrStack(body)) {
    add(CODE_OR_STACK_POINTS, "has a code block or stack trace");
  }
  const namesFile = pathsNamed(`${title}\n${body}`, options.repoFiles).length > 0 || (report.sonar !== undefined && options.repoFiles.has(report.sonar.file));
  if (namesFile) {
    add(REPO_FILE_POINTS, "names a file of the repository");
  }
  if (hasActualAndExpected(body)) {
    add(ACTUAL_EXPECTED_POINTS, "states an actual and an expected result");
  }
  if (looksLikeRequest(title)) {
    add(REQUEST_TITLE_POINTS, "the title reads as a feature request or a question");
  }
  if ([...labels].some((label) => penalties.has(label))) {
    add(PENALTY_POINTS, "penalty label");
  }
  const items = codeItems(`${title}\n${body}`);
  if (report.sonar !== undefined) {
    items.add(report.sonar.file.toLowerCase());
  }
  return {
    report,
    titleWords: wordSet(title),
    codeItems: items,
    references: report.source === "github" ? referenceTokens(body) : [],
    saidDuplicates: report.source === "github" ? duplicateReferenceTokens(body) : [],
    isDuplicateLabelled: labels.has("duplicate"),
    points,
    reasons,
  };
}

function timeOf(iso: string): number {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
}

/**
 * The deterministic candidates (SPEC 5.4): the reports are scored and merged by the rules of the ranking, then ordered by score,
 * the oldest report of the bug, and its key. A key that appears twice counts once, at its first place. The reasons are written
 * here and say nothing taken from a report.
 */
export function rankCandidates(reports: readonly BugReport[], options: RankOptions): TriagedBug[] {
  const seen = new Set<BugKey>();
  const unique: BugReport[] = [];
  for (const report of reports) {
    if (!seen.has(report.key)) {
      seen.add(report.key);
      unique.push(report);
    }
  }
  const weights = new Map<string, number>();
  for (const [label, weight] of Object.entries(options.labelWeights)) {
    const form = labelForm(label);
    weights.set(form, (weights.get(form) ?? 0) + weight);
  }
  const penalties = new Set(options.penaltyLabels.map(labelForm));
  const items = unique.map((report) => analyse(report, options, weights, penalties));

  // Merging: union-find over the positions in `unique`.
  const parent: number[] = unique.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while ((parent[root] ?? root) !== root) {
      root = parent[root] ?? root;
    }
    return root;
  };
  const join = (a: number, b: number): void => {
    parent[find(a)] = find(b);
  };
  const byKey = new Map<string, number>();
  const byUrl = new Map<string, number>();
  const byNumber = new Map<string, number>();
  unique.forEach((report, index) => {
    byKey.set(report.key, index);
    byUrl.set(report.url, index);
    if (report.key.startsWith("gh-")) {
      byNumber.set(`#${report.key.slice(3)}`, index);
    }
  });
  // (a) the same Sonar rule in the same file.
  const sonarGroups = new Map<string, number>();
  unique.forEach((report, index) => {
    if (report.sonar === undefined) {
      return;
    }
    const group = `${report.sonar.rule}\n${report.sonar.file}`;
    const first = sonarGroups.get(group);
    if (first === undefined) {
      sonarGroups.set(group, index);
    } else {
      join(first, index);
    }
  });
  // (b) a GitHub body that says "duplicate of" (or "same as", ...) right before a report; (c) a `duplicate` issue that names exactly
  // one other report. A plain mention merges nothing: the agent gets it as a hint.
  const targetOf = (token: string): number | undefined => byKey.get(token) ?? byNumber.get(token) ?? byUrl.get(token);
  items.forEach((item, index) => {
    if (item.report.source !== "github") {
      return;
    }
    for (const token of item.saidDuplicates) {
      const target = targetOf(token);
      if (target !== undefined && target !== index) {
        join(index, target);
      }
    }
    if (item.isDuplicateLabelled) {
      const named: number[] = [];
      for (const token of item.references) {
        const target = targetOf(token);
        if (target !== undefined && target !== index && !named.includes(target)) {
          named.push(target);
        }
      }
      const only = named[0];
      if (named.length === 1 && only !== undefined) {
        join(index, only);
      }
    }
  });
  // (d) similar titles that share a file path or identifier in code.
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const a = items[i];
      const b = items[j];
      if (a !== undefined && b !== undefined && find(i) !== find(j) && similarWords(a.titleWords, b.titleWords) && sharesItem(a.codeItems, b.codeItems)) {
        join(i, j);
      }
    }
  }

  const groups = new Map<number, Analysis[]>();
  items.forEach((item, index) => {
    const root = find(index);
    const list = groups.get(root);
    if (list === undefined) {
      groups.set(root, [item]);
    } else {
      list.push(item);
    }
  });
  const rows = [...groups.values()].flatMap((group) => {
    const ordered = [...group].sort((a, b) => compareCodeUnits(a.report.key, b.report.key));
    const canonical = ordered[0];
    if (canonical === undefined) {
      return [];
    }
    // The top member is the first of the highest score, so the canonical report wins a tie.
    const top = ordered.reduce((best, item) => (item.points > best.points ? item : best), canonical);
    const bonus = duplicateBonus(ordered.length);
    const reasons = top.reasons.length === 0 ? ["no score terms"] : [...top.reasons];
    if (ordered.length > 1) {
      reasons.push(`${ordered.length - 1} duplicate report${ordered.length === 2 ? "" : "s"} (+${bonus})`);
    }
    const bug: TriagedBug = {
      key: canonical.report.key,
      members: ordered.map((item) => item.report.key),
      title: canonical.report.title,
      rank: 0,
      score: top.points + bonus,
      reasons,
      reports: ordered.map((item) => item.report),
    };
    return [{ bug, oldest: Math.min(...ordered.map((item) => timeOf(item.report.createdAt))) }];
  });
  rows.sort((a, b) => {
    if (a.bug.score !== b.bug.score) {
      return b.bug.score - a.bug.score;
    }
    if (a.oldest !== b.oldest) {
      return a.oldest < b.oldest ? -1 : 1;
    }
    return compareCodeUnits(a.bug.key, b.bug.key);
  });
  return rows.slice(0, options.limit).map((row, index) => ({ ...row.bug, rank: index + 1 }));
}

export interface TriageResult {
  readonly backlog: readonly TriagedBug[];
  /** True when the agent's answer was not used and the candidates' own ranking stands. */
  readonly fellBack: boolean;
  /** Why it fell back; a fixed phrase, never text from the answer. */
  readonly reason?: string;
  /** The reports the agent called something other than a bug, which went behind every bug (SPEC 5.4); absent when none did. */
  readonly putLast?: PutLast;
}

export interface PutLast {
  /** Reports (merged ones count each member) put last. */
  readonly reports: number;
  readonly kinds: Readonly<Record<string, number>>;
}

const REASON_WORDS = 15;
const REASON_CHARS = 160;
const OTHER_KINDS: ReadonlySet<string> = new Set(["feature", "question", "elsewhere", "spam"]);

/** The agent's reason cut to 15 words on one line. It is text from the model, shown as such and never acted on. */
function shortReason(text: string | undefined): string {
  if (text === undefined) {
    return "";
  }
  const words: string[] = [];
  for (const word of text.split(/\s+/)) {
    if (word !== "" && words.length < REASON_WORDS) {
      words.push(word);
    }
  }
  return words.join(" ").slice(0, REASON_CHARS);
}

/**
 * What the agent said each report mentions, for the prompt: the keys of other candidates that a report names without saying it is a
 * duplicate. Written by code from keys only.
 */
export function mentionHints(bugs: readonly TriagedBug[]): Map<BugKey, BugKey[]> {
  const owner = new Map<string, BugKey>();
  for (const bug of bugs) {
    for (const report of bug.reports) {
      owner.set(report.key, bug.key);
      owner.set(report.url, bug.key);
      if (report.key.startsWith("gh-")) {
        owner.set(`#${report.key.slice(3)}`, bug.key);
      }
    }
  }
  const hints = new Map<BugKey, BugKey[]>();
  for (const bug of bugs) {
    for (const report of bug.reports) {
      if (report.source !== "github") {
        continue;
      }
      const named: BugKey[] = [];
      for (const token of referenceTokens(report.body.text)) {
        const target = owner.get(token);
        if (target !== undefined && target !== bug.key && !named.includes(target)) {
          named.push(target);
        }
      }
      if (named.length > 0) {
        hints.set(report.key, named);
      }
    }
  }
  return hints;
}

function ranked(bugs: readonly TriagedBug[], maxBugs: number, last: ReadonlySet<BugKey> = new Set()): TriagedBug[] {
  return bugs
    .map((bug, index) => ({ bug, index }))
    .sort((a, b) => Number(last.has(a.bug.key)) - Number(last.has(b.bug.key)) || b.bug.score - a.bug.score || a.index - b.index)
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
  // A key of a merged report stands for its bug.
  const canonicalOf = new Map<BugKey, BugKey>();
  for (const bug of candidates) {
    for (const member of bug.members) {
      canonicalOf.set(member, bug.key);
    }
  }
  const groups = output.duplicates.map((group) => group.map((key) => canonicalOf.get(key) ?? key));
  for (const members of mergeGroups(groups, new Set(byKey.keys()))) {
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
    // The bonus of the code's own merges is taken off each part and given again for the whole: at most 15 in total.
    const reports = parts.reduce((sum, bug) => sum + bug.members.length, 0);
    const base = Math.max(...parts.map((bug) => bug.score - duplicateBonus(bug.members.length)));
    results.push({
      key: canonical.key,
      members: ordered,
      title: canonical.title,
      rank: 0,
      score: base + duplicateBonus(reports),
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
  // A bug goes behind the others only when every report in it was called something other than a bug; an unknown kind is a bug.
  const last = new Set<BugKey>();
  const kinds: Record<string, number> = {};
  let putReports = 0;
  const marked = shifted.map((bug) => {
    const answers = bug.members.map((key) => output.kinds[key]);
    const found = answers.map((answer) => (answer?.kind ?? "bug").trim().toLowerCase());
    const kind = found[0] ?? "bug";
    if (!OTHER_KINDS.has(kind) || !found.every((item) => OTHER_KINDS.has(item))) {
      return bug;
    }
    last.add(bug.key);
    kinds[kind] = (kinds[kind] ?? 0) + 1;
    putReports += bug.members.length;
    const why = shortReason(answers[0]?.reason);
    return { ...bug, reasons: [...bug.reasons, `put last: the triage agent called it ${kind === "elsewhere" ? "a problem elsewhere" : `a ${kind}`}${why === "" ? "" : ` (${why})`}`] };
  });
  const putLast: PutLast | undefined = last.size === 0 ? undefined : { reports: putReports, kinds };
  return { backlog: ranked(marked, maxBugs, last), fellBack: false, ...(putLast === undefined ? {} : { putLast }) };
}
