import { decideVerdict } from "./skeptic.js";
import { readEvents } from "../log/events.js";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { holdsSecret, redact as redactPatterns } from "../log/redact.js";
import { ruleLabel } from "../proof/rules.js";
import { cleanText } from "../proof/vitest-json.js";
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

function prTitle(key: string, title: string): string {
  const oneLine = neutral(title).replaceAll("`", "").replace(/\s+/g, " ").trim().slice(0, 60);
  return `fix: ${key} ${oneLine}`.trim();
}

function fenced(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}text\n${neutral(text)}\n${fence}`;
}

function prBody(ctx: StepContext, marker: string, record: VerdictRecord, url: string): string {
  const rules = record.check.verdict.rules.map((r) => (r.notChecked === true ? `${r.id}: ${r.detail}` : `${r.id}: ${ruleLabel(r)}: ${r.detail}`)).join("\n");
  return [
    marker,
    "",
    `Draft fix for ${ctx.key}, written by Proof by Morning. It is a draft: a person must read it before it is merged.`,
    `Bug report: ${url}`,
    "",
    "Proof (rules P0 to P5, run by code on this fix; quoted text comes from the target's tests):",
    fenced(rules),
    "",
    "The red test before the fix:",
    fenced(record.check.verdict.redOutput),
  ].join("\n");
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
  const message = `fix: ${ctx.key}\n\nProof by Morning draft fix for ${ctx.key} (night ${ctx.nightId}). The bug report is linked in the pull request.`;
  const sha = await ctx.git.commit(worktree, message, ledger.startedAt);
  // The commit was built from the files read a moment ago; they must still be the ones the proof was made for.
  if (patchSha(ctx.layout.testPatch) !== proven.testSha || patchSha(ctx.layout.fixPatch(proven.attempt)) !== proven.fixSha) {
    throw new PublishRefusedError("a patch file changed while the commit was being built");
  }
  if (ctx.config.publish.mode === "dry-run") {
    return skip("publish.mode is dry-run: the commit was built, nothing was pushed");
  }

  const marker = `<!-- pbm:key=${ctx.key} night=${ctx.nightId} -->`;
  const existing = await ctx.github.findOpenPrByHead(branch);
  let pr: { number: number; url: string; headSha: string } | undefined;
  if (existing !== undefined) {
    if (!existing.body.includes(marker) || existing.headSha !== sha) {
      return skip("branch exists");
    }
    pr = { number: existing.number, url: existing.url, headSha: existing.headSha };
  } else if (ledger.counters.prsOpened >= ctx.config.night.maxDraftPrs) {
    ctx.events.append("cap.hit", { cap: "night.maxDraftPrs" }, { bugKey: ctx.key });
    return skip(`the night already opened ${ctx.config.night.maxDraftPrs} draft PRs`);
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
      // Redacted before it is cut and before `@` is changed, and once more after: a key is never cut in two first.
      title: redact(prTitle(ctx.key, redact(bug.title.text))),
      body: redact(prBody(ctx, marker, proven.record, report.url)),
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
