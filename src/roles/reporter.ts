import { decideVerdict } from "./skeptic.js";
import { logCapOnce, readEvents } from "../log/events.js";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { holdsSecret, redact as redactPatterns } from "../log/redact.js";
import { defuseReferences } from "./references.js";
import { ruleLabel } from "../proof/rules.js";
import { parsePatch } from "../proof/patch.js";
import { cleanText } from "../proof/vitest-json.js";
import { redExcerpt } from "../report/render.js";
import { setBugState } from "../state/ledger.js";
import type { BugState } from "../types.js";
import { bugOf, entryOf, logStep, settle } from "./context.js";
import type { StepContext } from "./context.js";
import { loadBugDisk, patchSha, vetoesBefore } from "./records.js";
import type { BugDisk, VerdictRecord } from "./records.js";

/** What the five ending steps hand on: the state the driver reads (SPEC 5.3). */
export interface TerminalOutput {
  readonly state: BugState;
  readonly reason?: string;
  readonly pr?: { readonly number: number; readonly url: string; readonly branch: string; readonly headSha: string };
}

/** `publish` was asked to publish something the files on disk do not prove. Never turned into a state: the step fails. */
export class PublishRefusedError extends Error {
  constructor(why: string) {
    super(`refusing to publish: ${why}`);
    this.name = "PublishRefusedError";
  }
}

function lastVerdict(disk: BugDisk): VerdictRecord | undefined {
  return disk.verdicts[disk.verdicts.length - 1]?.record;
}

/** `question`: the bug could not be reproduced (the draft is written in phase 3); a cap before the reproducer ran is `gave_up`. */
export async function questionStep(ctx: StepContext): Promise<TerminalOutput> {
  const finished = logStep(ctx, "question");
  const disk = await loadBugDisk(ctx, ctx.config.night.maxFixAttempts);
  const record = disk.reproduce?.record;
  if (record === undefined || record.reproduced) {
    throw new Error("question: there is no valid memo of a reproduction that failed");
  }
  const state: BugState = record.capped ? "gave_up" : "not_reproduced";
  await settle(ctx, state, record.reason);
  finished({ state });
  return { state, reason: record.reason };
}

/** `dispute`: the rules passed and the reviewer vetoed `maxVetoes` times. Needs that verdict on disk. */
export async function disputeStep(ctx: StepContext): Promise<TerminalOutput> {
  const finished = logStep(ctx, "dispute");
  const last = lastVerdict(await loadBugDisk(ctx, ctx.config.night.maxFixAttempts));
  if (last === undefined || !last.decision.disputed) {
    throw new Error("dispute: the last verdict on disk is not a dispute");
  }
  await settle(ctx, "disputed", last.decision.reason, last.attempt);
  finished({ state: "disputed" });
  return { state: "disputed", reason: last.decision.reason };
}

/** `unreviewed`: the rules passed, but no usable review could be had. Patches stay on disk. */
export async function unreviewedStep(ctx: StepContext): Promise<TerminalOutput> {
  const finished = logStep(ctx, "unreviewed");
  const last = lastVerdict(await loadBugDisk(ctx, ctx.config.night.maxFixAttempts));
  const why = last?.decision.unusableReason;
  if (last === undefined || !last.decision.unreviewed || why === undefined) {
    throw new Error("unreviewed: the last verdict on disk is not an unreviewed one");
  }
  await settle(ctx, "unreviewed", why, last.attempt);
  finished({ state: "unreviewed" });
  return { state: "unreviewed", reason: why };
}

/** `giveup`: attempts used up, or a cap. Refuses when the last verdict on disk is one that should have gone elsewhere. */
export async function giveupStep(ctx: StepContext): Promise<TerminalOutput> {
  const finished = logStep(ctx, "giveup");
  const maxAttempts = ctx.config.night.maxFixAttempts;
  const disk = await loadBugDisk(ctx, maxAttempts);
  const last = lastVerdict(disk);
  if (last !== undefined && (last.decision.accepted || last.decision.disputed || last.decision.unreviewed)) {
    throw new Error("giveup: the last verdict on disk accepted, disputed or left the bug unreviewed; it does not end as gave_up");
  }
  const reason = last === undefined ? "no fix attempt could be made" : last.decision.capped ? last.decision.reason : `${maxAttempts} fix attempt(s) used; last: ${last.decision.reason}`;
  await settle(ctx, "gave_up", reason, last?.attempt);
  finished({ state: "gave_up" });
  return { state: "gave_up", reason };
}

// ---- publish (SPEC 6.4) ----

/** The attempt that was accepted, with everything that proves it, read from disk and checked again from the start. */
function provenAttempt(ctx: StepContext, disk: BugDisk): { readonly attempt: number; readonly record: VerdictRecord; readonly testSha: string; readonly fixSha: string } {
  const verdict = lastVerdict(disk);
  const testSha = disk.testSha;
  if (disk.reproduce?.record.reproduced !== true || testSha === undefined) {
    throw new PublishRefusedError("there is no valid reproduction on disk");
  }
  if (verdict === undefined || !verdict.decision.accepted) {
    throw new PublishRefusedError("the last verdict on disk did not accept the attempt");
  }
  const attempt = disk.verdicts.length;
  const fix = disk.fixes.get(attempt);
  const check = disk.checks.get(attempt);
  if (verdict.attempt !== attempt || fix === undefined || check === undefined) {
    throw new PublishRefusedError(`attempt ${attempt} has no valid fix and check memo on disk`);
  }
  // The patch files are the ones the rules ran on.
  if (patchSha(ctx.layout.testPatch) !== testSha || patchSha(ctx.layout.fixPatch(attempt)) !== fix.record.fixPatch.sha256) {
    throw new PublishRefusedError("a patch file no longer has the hash the proof was made for");
  }
  // The decision is made again from the stored check and review: a memo that says "accepted" is not taken at its word.
  const again = decideVerdict(check.record, verdict.review, { vetoes: vetoesBefore(disk, attempt) }, ctx.config);
  if (!again.accepted) {
    throw new PublishRefusedError(`the stored rules and review do not accept attempt ${attempt}: ${again.reason}`);
  }
  return { attempt, record: verdict, testSha, fixSha: fix.record.fixPatch.sha256 };
}

const neutral = (text: string): string => cleanText(text).replaceAll("@", "＠");

function prTitle(key: string, title: string, fork: { readonly issue: number | undefined } | undefined): string {
  const oneLine = neutral(title).replaceAll("`", "").replace(/\s+/g, " ").trim().slice(0, 60);
  if (fork === undefined) {
    return `fix: ${key} ${oneLine}`.trim();
  }
  const tag = fork.issue === undefined ? `\`${key.replaceAll("`", "")}\`` : `issue ${fork.issue}`;
  return `fix: ${oneLine} (${tag})`;
}

export interface PublishTextsInput extends Omit<PrBodyInput, "budget" | "fork" | "title" | "marker"> {
  readonly key: string;
  readonly nightId: string;
  readonly marker: string;
  /** The issue title as the reporter wrote it. */
  readonly title: string;
  /** A fork night: the project the issue belongs to. */
  readonly fork?: { readonly targetRepo: string };
  readonly redact: (text: string) => string;
}

/**
 * The commit message, the PR title and the PR body. In a fork night each is passed whole through `defuseReferences`, so no text
 * GitHub reads as a reference reaches the upstream project, whatever its origin. The commit message holds nothing from outside.
 */
export function publishTexts(input: PublishTextsInput): { readonly message: string; readonly title: string; readonly body: string } {
  const issue = githubIssueNumber(input.key);
  const { key, nightId, redact, title, fork, ...rest } = input;
  if (fork === undefined) {
    return {
      message: `fix: ${key}\n\nProof by Morning draft fix for ${key} (night ${nightId}). The bug report is linked in the pull request.`,
      title: redact(prTitle(key, redact(title), undefined)),
      body: boundedPrBody({ ...rest, title: redact(title) }, redact),
    };
  }
  const defused = (text: string): string => defuseReferences(redact(text));
  const what = issue === undefined ? key : `issue ${issue} of ${fork.targetRepo}`;
  const message = defuseReferences(`fix: ${issue === undefined ? key : `issue ${issue}`}\n\nProof by Morning draft fix for ${what} (night ${nightId}). The bug report is linked in the pull request.`, { markdown: false });
  return {
    message,
    title: defuseReferences(redact(prTitle(key, redact(title), { issue }))),
    body: boundedPrBody({ ...rest, title: redact(title), fork: { targetRepo: fork.targetRepo, issue } }, defused),
  };
}

/** The number of a GitHub issue from the key `gh-<number>`; undefined for any other key. */
function githubIssueNumber(key: string): number | undefined {
  if (!key.startsWith("gh-")) {
    return undefined;
  }
  const digits = key.slice(3);
  for (let i = 0; i < digits.length; i += 1) {
    const code = digits.charCodeAt(i);
    if (code < 48 || code > 57) {
      return undefined;
    }
  }
  return digits === "" ? undefined : Number(digits);
}

/** The most a PR body may hold (GitHub's own limit is 65,536). The quoted text is cut inside its fence, never after it. */
export const MAX_BODY_CHARS = 60_000;
const RED_OUTPUT_LINES = 40;
const CELL_CHARS = 120;

/** At most `max` UTF-16 code units, never cutting a surrogate pair in two. */
function cutUnits(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** The first `max` lines, and whether any were left out. */
function firstLines(text: string, max: number): { readonly text: string; readonly cut: boolean } {
  let end = 0;
  let seen = 0;
  while (seen < max) {
    const next = text.indexOf("\n", end);
    if (next < 0) {
      return { text, cut: false };
    }
    end = next + 1;
    seen += 1;
  }
  return end >= text.length ? { text, cut: false } : { text: text.slice(0, end - 1), cut: true };
}

/** Quoted text, neutralised and cut to `maxChars` before the fence closes; the fence is longer than any run of backticks inside. */
function fenced(text: string, maxChars: number): string {
  const cleaned = neutral(text);
  const quoted = cleaned.length > maxChars ? `${cutUnits(cleaned, maxChars)}\n[cut]` : cleaned;
  const longest = Math.max(0, ...[...quoted.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}text\n${quoted}\n${fence}`;
}

/** One table cell: one line, no pipe, no link, no tag, no mention. */
function cell(text: string): string {
  let out = "";
  for (const char of neutral(text)) {
    out += CELL_REPLACEMENTS.get(char) ?? char;
  }
  return cutUnits(out.trim(), CELL_CHARS);
}

const CELL_REPLACEMENTS: ReadonlyMap<string, string> = new Map([
  ["|", "¦"],
  ["`", "'"],
  ["<", "＜"],
  // `&gt;` shows as ">" in Markdown, and a raw ">" could start a quote or close a tag, so the protection stays.
  [">", "&gt;"],
  ["[", "［"],
  ["]", "］"],
  ["\n", " "],
  ["\r", " "],
  ["\t", " "],
]);

export interface PrBodyInput {
  readonly marker: string;
  readonly url: string;
  readonly rules: readonly { readonly id: string; readonly pass: boolean; readonly detail: string; readonly notChecked?: true }[];
  readonly redOutput: string;
  readonly title: string;
  /** The files the fix changes, with the lines it adds and removes. */
  readonly files: readonly { readonly path: string; readonly added: number; readonly removed: number }[];
  readonly attempt: number;
  readonly maxAttempts: number;
  /**
   * A fork night: the issue of the upstream project is named as text in code style, never as a link, a reference or a closing
   * keyword, so GitHub makes no cross-reference on it; `issue` is the number of a GitHub issue.
   */
  readonly fork?: { readonly targetRepo: string; readonly issue: number | undefined };
  /** The most characters of quoted text; the caller lowers it until the whole body fits (the redaction can lengthen it). */
  readonly budget: number;
}

function bugReportLines(input: PrBodyInput): string[] {
  const fork = input.fork;
  const head =
    fork === undefined || fork.issue === undefined
      ? [`Bug report: ${input.url}`]
      : [`Bug report: \`${fork.targetRepo} issue ${fork.issue}\``, "", "This is a fork-only draft; it was not sent to the upstream project."];
  const files = input.files.map((f) => `- \`${cell(f.path)}\` (+${f.added} -${f.removed})`);
  return [...head, "", `Issue: ${cell(input.title)}`, ...(files.length === 0 ? [] : ["", "The fix changes:", ...files])];
}

/** The files of a fix patch with the lines added and removed; nothing for a patch that cannot be read. */
export function fixFiles(patchText: string): PrBodyInput["files"] {
  return parsePatch(patchText).files.map((f) => ({ path: f.path, added: f.added.length, removed: f.removedLines }));
}

/** The body of the draft PR: the marker first, then the sections of SPEC 6.4 in order. */
export function buildPrBody(input: PrBodyInput): string {
  const red = firstLines(redExcerpt(input.redOutput), RED_OUTPUT_LINES);
  const table = [
    "| Rule | Result | Detail |",
    "|---|---|---|",
    ...input.rules.map((r) => `| ${cell(r.id)} | ${r.notChecked === true ? "not checked" : ruleLabel(r)} | ${cell(r.detail)} |`),
  ];
  return [
    input.marker,
    "",
    "## What was wrong",
    "",
    ...bugReportLines(input),
    "",
    "## The new test, red before the fix",
    "",
    `Output of the new test on the base commit${red.cut ? ` (cut to ${RED_OUTPUT_LINES} lines)` : ""}; quoted text comes from the target's tests:`,
    fenced(red.text, input.budget),
    "",
    "## Proof rules",
    "",
    ...table,
    "",
    `Fix attempts: ${input.attempt} of ${input.maxAttempts}.`,
    "",
    "A separate reviewer agent read the fix and did not object.",
    "",
    "Draft from Proof by Morning. Review before merging.",
  ].join("\n");
}

/** The body, redacted, at most `MAX_BODY_CHARS` long: the quoted text shrinks until it is, so a fence is never cut off. */
export function boundedPrBody(input: Omit<PrBodyInput, "budget">, redact: (text: string) => string): string {
  let budget = 40_000;
  let body = redact(buildPrBody({ ...input, budget }));
  while (body.length > MAX_BODY_CHARS && budget > 0) {
    budget = Math.floor(budget / 2);
    body = redact(buildPrBody({ ...input, budget }));
  }
  return body;
}

/**
 * SPEC 6.4 `publish`: check from disk that this attempt was accepted for exactly these patches, then cap, deterministic
 * commit, remote branch, push, find or open the draft PR, one ledger write. Every step before the ledger write is safe
 * to repeat; a PR that already exists for the branch with this night's marker is recorded, not opened again.
 */
export async function publishStep(ctx: StepContext): Promise<TerminalOutput> {
  const finished = logStep(ctx, "publish");
  const disk = await loadBugDisk(ctx, ctx.config.night.maxFixAttempts);
  const proven = provenAttempt(ctx, disk);
  const ledger = await ctx.ledger.load(ctx.nightId);
  if (ledger === undefined) {
    throw new Error(`night ${ctx.nightId} has no ledger`);
  }
  const { bug, report } = bugOf(ledger, ctx.key);
  const entry = entryOf(ledger, ctx.key);
  const redact = ctx.redact ?? ((text: string): string => redactPatterns(text));
  const branch = `pbm/${ctx.key}`;
  const done = (out: TerminalOutput): TerminalOutput => {
    finished({ state: out.state });
    return out;
  };
  if (entry.state === "published" && entry.pr !== undefined) {
    // A kill between the ledger write and the log leaves the move unlogged: it is logged now.
    logPublished(ctx, "accepted", proven.attempt);
    return done({ state: "published", pr: entry.pr });
  }
  await settle(ctx, "accepted", undefined, proven.attempt);
  const skip = async (reason: string): Promise<TerminalOutput> => {
    await settle(ctx, "publish_skipped_cap", reason, proven.attempt);
    return done({ state: "publish_skipped_cap", reason });
  };

  const base = ctx.config.target;
  const worktree = ctx.layout.worktree("publish");
  // The patches cannot be rewritten after the proof, so a patch that holds a secret is not published at all. The reason does
  // not show it. Files below .pbm are private state and are left as they are.
  for (const patch of [ctx.layout.testPatch, ctx.layout.fixPatch(proven.attempt)]) {
    if (holdsSecret(readFileSync(patch, "latin1"), ctx.secrets?.() ?? [])) {
      return skip(`a patch (${basename(patch)}) holds what looks like a secret (a key, a token or a value from the environment); it was not pushed, and the patches are kept for a person to read`);
    }
  }
  await ctx.git.freshWorktree(worktree, disk.baseSha);
  await ctx.git.applyPatch(worktree, ctx.layout.testPatch);
  await ctx.git.applyPatch(worktree, ctx.layout.fixPatch(proven.attempt));
  // The commit message holds nothing that comes from outside (no issue title): the same night builds the same sha after a
  // restart whatever secrets the environment holds then, and nothing can be redacted out of a commit once it is made.
  const fork = ctx.config.publish.github;
  const marker = `<!-- pbm:key=${ctx.key} night=${ctx.nightId} -->`;
  const texts = publishTexts({
    key: ctx.key,
    nightId: ctx.nightId,
    marker,
    url: report.url,
    rules: proven.record.check.verdict.rules,
    redOutput: proven.record.check.verdict.redOutput,
    title: bug.title.text,
    files: fixFiles(readFileSync(ctx.layout.fixPatch(proven.attempt), "utf8")),
    attempt: proven.attempt,
    maxAttempts: ctx.config.night.maxFixAttempts,
    ...(fork === undefined ? {} : { fork: { targetRepo: `${base.github.owner}/${base.github.repo}` } }),
    redact,
  });
  const sha = await ctx.git.commit(worktree, texts.message, ledger.startedAt);
  // The commit was built from the files read a moment ago; they must still be the ones the proof was made for.
  if (patchSha(ctx.layout.testPatch) !== proven.testSha || patchSha(ctx.layout.fixPatch(proven.attempt)) !== proven.fixSha) {
    throw new PublishRefusedError("a patch file changed while the commit was being built");
  }
  if (ctx.config.publish.mode === "dry-run") {
    return skip("publish.mode is dry-run: the commit was built, nothing was pushed");
  }
  if (fork !== undefined) {
    // The pull request must hold only the fix: the fork's base branch has to be where this night started. Nothing is pushed to it, ever.
    const forkBase = await ctx.git.remoteBranchSha(base.baseBranch);
    if (forkBase !== disk.baseSha) {
      return skip(`the fork's ${base.baseBranch} is not at the base commit ${disk.baseSha.slice(0, 7)}: sync the fork`);
    }
  }

  const existing = await ctx.github.findOpenPrByHead(branch);
  let pr: { number: number; url: string; headSha: string } | undefined;
  if (existing !== undefined) {
    if (!existing.body.includes(marker) || existing.headSha !== sha) {
      return skip("branch exists");
    }
    pr = { number: existing.number, url: existing.url, headSha: existing.headSha };
  } else if (ledger.counters.prsOpened >= ctx.config.night.maxDraftPrs) {
    const detail = `the night already opened ${ctx.config.night.maxDraftPrs} draft PRs`;
    logCapOnce(ctx.events, "night.maxDraftPrs", detail, { bugKey: ctx.key });
    return skip(detail);
  }
  const remote = await ctx.git.remoteBranchSha(branch);
  if (remote !== undefined && remote !== sha) {
    return skip("branch exists");
  }
  if (remote === undefined) {
    await ctx.git.pushBranch(worktree, branch, sha);
  }
  if (pr === undefined) {
    const opened = await ctx.github.openDraftPr({
      branch,
      base: base.baseBranch,
      title: texts.title,
      body: texts.body,
      labels: [ctx.config.publish.label],
      headSha: sha,
    });
    pr = { number: opened.number, url: opened.url, headSha: sha };
  }
  const recorded = { number: pr.number, url: pr.url, branch, headSha: pr.headSha };
  await ctx.ledger.update((current) => {
    const now = entryOf(current, ctx.key);
    if (now.pr !== undefined) {
      return current;
    }
    const moved = setBugState(current, ctx.key, "published", undefined, ctx.clock.now().toISOString());
    const after = entryOf(moved, ctx.key);
    return {
      ...moved,
      counters: { ...moved.counters, prsOpened: moved.counters.prsOpened + 1 },
      bugs: { ...moved.bugs, [ctx.key]: { ...after, pr: recorded } },
    };
  });
  ctx.events.append("pr.opened", { number: recorded.number, url: recorded.url, branch }, { bugKey: ctx.key, attempt: proven.attempt });
  logPublished(ctx, "accepted", proven.attempt);
  return done({ state: "published", pr: recorded });
}

/** `bug.state` to `published`, once: the ledger write of `publish` moves the bug itself, so it logs the move itself. */
function logPublished(ctx: StepContext, from: BugState, attempt: number): void {
  const logged = readEvents(ctx.events.file).some((event) => event.type === "bug.state" && event.bugKey === ctx.key && (event.data as { to?: unknown }).to === "published");
  if (!logged) {
    ctx.events.append("bug.state", { from, to: "published" }, { bugKey: ctx.key, attempt });
  }
}
