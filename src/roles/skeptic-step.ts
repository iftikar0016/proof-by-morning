import { mkdirSync } from "node:fs";
import { reviewerInput } from "../agents/input.js";
import { p0 } from "../proof/rules.js";
import { hashCanonical } from "../state/hash.js";
import { BaselineNotGreenError } from "./errors.js";
import { bugOf, entryOf, logStep, settle } from "./context.js";
import type { StepContext } from "./context.js";
import { cappedCheckOf, checkInputs, currentAttempt, loadBugDisk, readCapReason, tamperOf, vetoesBefore, verdictInputs, writeRecord } from "./records.js";
import type { BugDisk, CheckRecord, DecisionRecord, VerdictRecord } from "./records.js";
import { decideVerdict, runSkeptic } from "./skeptic.js";
import type { VerdictDecision } from "./skeptic.js";

/** What the `skeptic` step hands on (SPEC 5.2). */
export type SkepticOutput = CheckRecord;

/** What the `verdict` step hands on (SPEC 5.2). */
export interface VerdictOutput {
  readonly attempt: number;
  readonly accepted: boolean;
  readonly disputed: boolean;
  readonly unreviewed: boolean;
  readonly capped: boolean;
  readonly vetoed: boolean;
  readonly reason: string;
  readonly vetoes: number;
}

function requireReproduction(disk: BugDisk): string {
  if (disk.reproduce?.record.reproduced !== true || disk.testSha === undefined) {
    throw new Error("there is no valid reproduction of this bug on disk");
  }
  return disk.testSha;
}

function noFixReason(ctx: StepContext, attempt: number, maxAttempts: number): string {
  return attempt > maxAttempts ? `all ${maxAttempts} fix attempts are used` : (readCapReason(ctx, attempt) ?? "there is no fix to check: a cap was hit before the fixer ran");
}

function cappedCheck(attempt: number, reason: string): CheckRecord {
  const base = cappedCheckOf(attempt);
  return { ...base, verdict: { ...base.verdict, reason } };
}

/**
 * SPEC 6.3 `skeptic` attempt n: the check of the attempt whose fix is on disk and has no verdict yet. P0 to P5 are run
 * by `runSkeptic` from the two patch files, in fresh worktrees; nothing the fixer or the reproducer said is read. A
 * check that is on disk and still fits the patches and the baseline is returned as it is. An attempt with no fix (a cap
 * was hit before the fixer ran) comes back as `capped`.
 */
export async function skepticStep(ctx: StepContext): Promise<SkepticOutput> {
  const maxAttempts = ctx.config.night.maxFixAttempts;
  const disk = await loadBugDisk(ctx, maxAttempts);
  const testSha = requireReproduction(disk);
  const attempt = currentAttempt(disk);
  const finished = logStep(ctx, "skeptic", attempt);
  const memo = disk.checks.get(attempt);
  if (memo !== undefined) {
    await settle(ctx, "checking", undefined, attempt);
    finished({ memo: true });
    return memo.record;
  }
  const fix = disk.fixes.get(attempt);
  if (fix === undefined) {
    finished({ capped: true });
    return cappedCheck(attempt, noFixReason(ctx, attempt, maxAttempts));
  }
  await settle(ctx, "checking", undefined, attempt);
  const ledger = await ctx.ledger.load(ctx.nightId);
  if (ledger === undefined) {
    throw new Error(`night ${ctx.nightId} has no ledger`);
  }
  const { report } = bugOf(ledger, ctx.key);
  const scratch = ctx.layout.scratch(attempt);
  mkdirSync(scratch, { recursive: true });
  const baseline = await ctx.baseline();
  // A baseline that is not green is not this attempt's fault: it ends the step, it is not a rejection of the fix.
  const zero = p0(baseline);
  if (!zero.pass) {
    throw new BaselineNotGreenError(zero.detail);
  }
  const result = await runSkeptic({
    git: ctx.git,
    testbox: ctx.testbox,
    sonar: ctx.sonar,
    paths: { worktree: ctx.layout.worktree("proof"), testPatch: ctx.layout.testPatch, fixPatch: ctx.layout.fixPatch(attempt), scratch },
    baseSha: disk.baseSha,
    baseline,
    attempt,
    tamper: tamperOf(ctx),
    testTimeoutMs: ctx.config.sandbox.testTimeoutMinutes * 60_000,
    report,
  });
  if (result.rulesPassed !== result.verdict.accepted || (result.rulesPassed && result.reviewInput === undefined)) {
    throw new Error("the Skeptic's result disagrees with itself");
  }
  const record: CheckRecord = {
    attempt,
    rulesPassed: result.rulesPassed,
    capped: false,
    verdict: result.verdict,
    ...(result.reviewInput === undefined ? {} : { reviewInput: reviewerInput(result.reviewInput) }),
  };
  await writeRecord(ctx, ctx.layout.memo(`check-a${attempt}`), { step: "check", attempt }, hashCanonical(checkInputs(ctx, disk.baseSha, attempt, testSha, fix.record.fixPatch.sha256, hashCanonical(baseline))), record);
  ctx.events.append("proof.result", { accepted: record.verdict.accepted, reason: record.verdict.reason, rules: record.verdict.rules.map((r) => ({ id: r.id, pass: r.pass, detail: r.detail, ...(r.notChecked === true ? { notChecked: true } : {}) })), redOutput: record.verdict.redOutput.slice(0, 600), counts: record.verdict.counts }, { bugKey: ctx.key, attempt });
  finished({ memo: false, rulesPassed: record.rulesPassed });
  return record;
}

function outputOf(decision: DecisionRecord): VerdictOutput {
  const { attempt, accepted, disputed, unreviewed, capped, vetoed, reason, vetoes } = decision;
  return { attempt, accepted, disputed, unreviewed, capped, vetoed, reason, vetoes };
}

/** Puts a decision into the ledger. Every write is absolute (vetoes are set, not added to), so doing it twice changes nothing. */
async function applyDecision(ctx: StepContext, decision: DecisionRecord): Promise<void> {
  await ctx.ledger.update((ledger) => {
    const entry = entryOf(ledger, ctx.key);
    const next = { ...entry, vetoes: decision.vetoes, attempts: Math.max(entry.attempts, decision.attempt), ...(decision.reviewerNote === undefined ? {} : { reviewerNote: decision.reviewerNote }) };
    return { ...ledger, bugs: { ...ledger.bugs, [ctx.key]: next } };
  });
  if (decision.accepted) {
    await settle(ctx, "accepted", undefined, decision.attempt);
  } else if (!decision.capped && !decision.disputed && !decision.unreviewed) {
    await settle(ctx, "rejected", decision.reason, decision.attempt);
  }
}

/**
 * SPEC 6.3 `verdict` attempt n: `decideVerdict` on the check read from disk and the review text the graph passed in.
 * Only the review comes from the graph; the rules, the attempt and the patches come from disk. The first decision for
 * an attempt is final: it is written to `skeptic-a<n>.json`, and a step that runs again returns it, so a veto is counted
 * once however often the process is killed.
 */
export async function verdictStep(ctx: StepContext, review: unknown): Promise<VerdictOutput> {
  const maxAttempts = ctx.config.night.maxFixAttempts;
  const disk = await loadBugDisk(ctx, maxAttempts);
  const testSha = requireReproduction(disk);
  const attempt = currentAttempt(disk);
  const finished = logStep(ctx, "verdict", attempt);
  const existing = disk.verdicts[attempt - 1];
  if (existing !== undefined) {
    await applyDecision(ctx, existing.record.decision);
    finished({ memo: true });
    return outputOf(existing.record.decision);
  }
  const fix = disk.fixes.get(attempt);
  const check = disk.checks.get(attempt);
  if (fix !== undefined && check === undefined) {
    throw new Error(`there is no valid check of attempt ${attempt} on disk to decide from`);
  }
  const record = check?.record ?? cappedCheck(attempt, noFixReason(ctx, attempt, maxAttempts));
  const decided: VerdictDecision = decideVerdict(record, typeof review === "string" ? review : null, { vetoes: vetoesBefore(disk, attempt) }, ctx.config);
  const decision: DecisionRecord = {
    attempt: decided.attempt,
    accepted: decided.accepted,
    disputed: decided.disputed,
    unreviewed: decided.unreviewed,
    capped: decided.capped,
    vetoed: decided.vetoed,
    reason: decided.capped ? record.verdict.reason : decided.reason,
    vetoes: decided.vetoes,
    ...(decided.reviewerNote === undefined ? {} : { reviewerNote: decided.reviewerNote }),
    ...(decided.unusableReason === undefined ? {} : { unusableReason: decided.unusableReason }),
  };
  if (decision.unusableReason !== undefined) {
    ctx.events.append("review.unusable", { reason: decision.unusableReason }, { bugKey: ctx.key, attempt });
  } else if (record.rulesPassed && !decision.capped) {
    ctx.events.append("review.result", { vetoed: decision.vetoed, accepted: decision.accepted }, { bugKey: ctx.key, attempt });
  }
  if (attempt <= maxAttempts) {
    const stored: VerdictRecord = { attempt, decision, check: record, review: typeof review === "string" ? review.slice(0, 200_000) : null, testSha, ...(fix === undefined ? {} : { fixSha: fix.record.fixPatch.sha256 }) };
    await writeRecord(ctx, ctx.layout.memo(`skeptic-a${attempt}`), { step: "verdict", attempt }, hashCanonical(verdictInputs(ctx, attempt, check?.hash ?? "none", testSha, fix?.record.fixPatch.sha256)), stored);
  }
  await applyDecision(ctx, decision);
  finished({ memo: false, accepted: decision.accepted });
  return outputOf(decision);
}
