import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { z } from "zod";
import { UNUSABLE_REASONS } from "../agents/marker.js";
import type { ProofVerdict, RuleResult } from "../proof/rules.js";
import { atomicWriteJson } from "../state/atomic.js";
import { hashCanonical } from "../state/hash.js";
import type { StepContext } from "./context.js";
import { bugOf } from "./context.js";
import { FIXER_PROMPT, REPRODUCER_PROMPT } from "./prompts.js";

/**
 * What the steps leave on disk, and how it is read back (SPEC 6.3). A memo is a claim, not a proof: it counts only if
 * it can be read, says it was written for this night, bug, step and attempt, was written for the inputs the step has
 * now, holds an output of the right shape that still has the hash it was written with, and, when it names a patch, the
 * patch file still has the recorded hash. Anything else is a miss and the step does its work again.
 */

const sha = z.string().regex(/^[0-9a-f]{64}$/);
const patchSig = z.strictObject({ sha256: sha, files: z.array(z.string()) });
// `exactOptionalPropertyTypes` makes zod's optional (`string | undefined`) differ from the port types, so these two are
// typed by the types the rest of the code uses.
const rule = z.strictObject({
  id: z.enum(["P0", "P1", "P2", "P3", "P4", "P5"]),
  pass: z.boolean(),
  detail: z.string(),
  evidence: z.string().optional(),
  notChecked: z.literal(true).optional(),
}) as unknown as z.ZodType<RuleResult>;
const proofVerdict = z.strictObject({
  accepted: z.boolean(),
  attempt: z.number().int().min(0),
  rules: z.array(rule),
  reason: z.string(),
  redOutput: z.string(),
  counts: z.strictObject({ baselinePassed: z.number(), afterPassed: z.number(), newTests: z.number() }),
}) as unknown as z.ZodType<ProofVerdict>;
// 10 attempts at most, and one more in a second pass.
const attemptNo = z.number().int().min(1).max(11);

export const reproduceRecord = z.strictObject({
  reproduced: z.boolean(),
  capped: z.boolean(),
  reason: z.string(),
  testPatch: patchSig.optional(),
  redOutput: z.string().optional(),
  /** The reproducer's final answer (outside text, redacted, at most 2000 characters): a second pass quotes it. */
  answer: z.string().optional(),
});
export const fixRecord = z.strictObject({
  attempt: attemptNo,
  capped: z.literal(false),
  reason: z.string().optional(),
  fixPatch: patchSig,
  tirion: z.strictObject({ status: z.string(), exitCode: z.number(), sessionId: z.string(), costUsd: z.number().optional() }).optional(),
});
export const checkRecord = z.strictObject({
  attempt: attemptNo,
  rulesPassed: z.boolean(),
  capped: z.boolean(),
  verdict: proofVerdict,
  reviewInput: z.string().optional(),
});
export const decisionRecord = z.strictObject({
  attempt: attemptNo,
  accepted: z.boolean(),
  disputed: z.boolean(),
  unreviewed: z.boolean(),
  capped: z.boolean(),
  vetoed: z.boolean(),
  reason: z.string(),
  vetoes: z.number().int().min(0),
  reviewerNote: z.strictObject({ text: z.string(), untrusted: z.literal(true) }).optional(),
  unusableReason: z.enum(UNUSABLE_REASONS).optional(),
});
export const verdictRecord = z.strictObject({
  attempt: attemptNo,
  decision: decisionRecord,
  check: checkRecord,
  review: z.string().nullable(),
  testSha: sha,
  fixSha: sha.optional(),
});
export const tirionDoneRecord = z.strictObject({ sessionId: z.string(), status: z.string(), costUsd: z.number().optional() });

export const capRecord = z.strictObject({ reason: z.string() });

/** Why attempt `n` could not start (a cap), as the fix step wrote it; the verdict of that attempt quotes it. */
export function readCapReason(ctx: StepContext, attempt: number): string | undefined {
  return readRecord(ctx, ctx.layout.memo(`cap-a${attempt}`), { step: "cap", attempt }, hashCanonical({ v: 1, step: "cap", nightId: ctx.nightId, bugKey: ctx.key, attempt }), capRecord)?.reason;
}

export function writeCapReason(ctx: StepContext, attempt: number, reason: string): Promise<void> {
  return writeRecord(ctx, ctx.layout.memo(`cap-a${attempt}`), { step: "cap", attempt }, hashCanonical({ v: 1, step: "cap", nightId: ctx.nightId, bugKey: ctx.key, attempt }), { reason });
}

export type ReproduceRecord = z.infer<typeof reproduceRecord>;
export type FixRecord = z.infer<typeof fixRecord>;
export type CheckRecord = z.infer<typeof checkRecord>;
export type DecisionRecord = z.infer<typeof decisionRecord>;
export type VerdictRecord = z.infer<typeof verdictRecord>;

export interface MemoId {
  readonly step: string;
  readonly attempt: number;
}

const memoFile = z.object({
  version: z.literal(1),
  step: z.string(),
  nightId: z.string(),
  bugKey: z.string(),
  attempt: z.number(),
  inputsHash: z.string(),
  outputHash: z.string(),
  output: z.unknown(),
});

/** The output of a valid memo, or undefined. Never throws for what is in the file. */
export function readRecord<T>(ctx: StepContext, file: string, id: MemoId, inputsHash: string, schema: z.ZodType<T>): T | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  const memo = memoFile.safeParse(raw);
  if (!memo.success) {
    return undefined;
  }
  const m = memo.data;
  if (m.step !== id.step || m.attempt !== id.attempt || m.nightId !== ctx.nightId || m.bugKey !== ctx.key || m.inputsHash !== inputsHash || m.outputHash !== hashCanonical(m.output)) {
    return undefined;
  }
  const output = schema.safeParse(m.output);
  return output.success ? output.data : undefined;
}

export function writeRecord(ctx: StepContext, file: string, id: MemoId, inputsHash: string, output: unknown): Promise<void> {
  return atomicWriteJson(file, { version: 1, step: id.step, nightId: ctx.nightId, bugKey: ctx.key, attempt: id.attempt, inputsHash, outputHash: hashCanonical(output), output });
}

export const recordHash = (output: unknown): string => hashCanonical(output);

const MAX_PATCH_BYTES = 8 * 1024 * 1024;

/** sha256 of the patch file if it is a regular file of sane size, else undefined. */
export function patchSha(file: string): string | undefined {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_PATCH_BYTES) {
      return undefined;
    }
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch {
    return undefined;
  }
}

// ---- the inputs each memo depends on (SPEC 6.3) ----

export function reproduceInputs(ctx: StepContext, baseSha: string, reportHash: string): unknown {
  return { v: 1, step: "reproduce", nightId: ctx.nightId, bugKey: ctx.key, baseSha, reportHash, prompt: REPRODUCER_PROMPT.version, tamper: tamperOf(ctx) };
}

export function fixInputs(ctx: StepContext, baseSha: string, attempt: number, testSha: string, previous: readonly string[], reportHash: string): unknown {
  return { v: 1, step: "fix", nightId: ctx.nightId, bugKey: ctx.key, attempt, baseSha, testSha, previous, reportHash, prompt: FIXER_PROMPT.version };
}

export function checkInputs(ctx: StepContext, baseSha: string, attempt: number, testSha: string, fixSha: string, baselineHash: string): unknown {
  return { v: 1, step: "check", nightId: ctx.nightId, bugKey: ctx.key, attempt, baseSha, testSha, fixSha, baselineHash, tamper: tamperOf(ctx) };
}

/** `checkHash` is "none" for an attempt that had nothing to check (a cap hit before the fix). */
export function verdictInputs(ctx: StepContext, attempt: number, checkHash: string, testSha: string, fixSha: string | undefined): unknown {
  return { v: 1, step: "verdict", nightId: ctx.nightId, bugKey: ctx.key, attempt, checkHash, testSha, fixSha: fixSha ?? null, maxVetoes: ctx.config.agents.reviewer.maxVetoes };
}

export function tamperOf(ctx: StepContext): { testGlobs: readonly string[]; protectedGlobs: readonly string[] } {
  return { testGlobs: ctx.config.target.testGlobs, protectedGlobs: ctx.config.target.protectedGlobs };
}

/** A decision that ends the loop: the bug is accepted, disputed, unreviewed or capped. */
export function isTerminalDecision(d: DecisionRecord): boolean {
  return d.accepted || d.disputed || d.unreviewed || d.capped;
}

// ---- what is on disk for one bug ----

export interface BugDisk {
  readonly baseSha: string;
  readonly reportHash: string;
  readonly reproduce?: { readonly record: ReproduceRecord; readonly hash: string };
  /** Valid fix memos by attempt. */
  readonly fixes: ReadonlyMap<number, { readonly record: FixRecord; readonly hash: string }>;
  readonly checks: ReadonlyMap<number, { readonly record: CheckRecord; readonly hash: string }>;
  /** The valid verdict memos of attempts 1..k, in order, with no gap. */
  readonly verdicts: readonly { readonly record: VerdictRecord; readonly hash: string }[];
  readonly testSha?: string;
}

/**
 * Reads and checks everything the bug has on disk, in the order it was written, so that every memo is judged against
 * the memos before it: a fix memo against the test patch and the verdicts of the earlier attempts, a check against the
 * two patches, a verdict against its check. Attempts are numbered from this, never from a counter in memory.
 */
export async function loadBugDisk(ctx: StepContext, maxAttempts: number): Promise<BugDisk> {
  const ledger = await ctx.ledger.load(ctx.nightId);
  if (ledger === undefined) {
    throw new Error(`night ${ctx.nightId} has no ledger`);
  }
  const baseSha = ledger.baseSha;
  const reportHash = hashCanonical(bugOf(ledger, ctx.key).bug.reports);
  const repro = readRecord(ctx, ctx.layout.memo("reproduce"), { step: "reproduce", attempt: 0 }, hashCanonical(reproduceInputs(ctx, baseSha, reportHash)), reproduceRecord);
  const reproduce = repro !== undefined && patchOk(repro.testPatch, ctx.layout.testPatch) && (repro.reproduced === (repro.testPatch !== undefined)) ? { record: repro, hash: recordHash(repro) } : undefined;
  const fixes = new Map<number, { record: FixRecord; hash: string }>();
  const checks = new Map<number, { record: CheckRecord; hash: string }>();
  const verdicts: { record: VerdictRecord; hash: string }[] = [];
  const testSha = reproduce?.record.testPatch?.sha256;
  if (reproduce === undefined || !reproduce.record.reproduced || testSha === undefined) {
    return { baseSha, reportHash, ...(reproduce === undefined ? {} : { reproduce }), fixes, checks, verdicts };
  }
  const baselineHash = hashCanonical(await ctx.baseline());
  for (let n = 1; n <= maxAttempts; n += 1) {
    const fixRec: FixRecord | undefined = readRecord(ctx, ctx.layout.memo(`fix-a${n}`), { step: "fix", attempt: n }, hashCanonical(fixInputs(ctx, baseSha, n, testSha, verdicts.map((v) => v.hash), reportHash)), fixRecord);
    const fix: { record: FixRecord; hash: string } | undefined = fixRec !== undefined && fixRec.attempt === n && patchOk(fixRec.fixPatch, ctx.layout.fixPatch(n)) ? { record: fixRec, hash: recordHash(fixRec) } : undefined;
    if (fix !== undefined) {
      fixes.set(n, fix);
      const fixSha: string = fix.record.fixPatch.sha256;
      const checkRec: CheckRecord | undefined = readRecord(ctx, ctx.layout.memo(`check-a${n}`), { step: "check", attempt: n }, hashCanonical(checkInputs(ctx, baseSha, n, testSha, fixSha, baselineHash)), checkRecord);
      if (checkRec !== undefined && checkRec.attempt === n && checkConsistent(checkRec)) {
        checks.set(n, { record: checkRec, hash: recordHash(checkRec) });
      }
    }
    const check = checks.get(n);
    const verdictRec: VerdictRecord | undefined = readRecord(ctx, ctx.layout.memo(`skeptic-a${n}`), { step: "verdict", attempt: n }, hashCanonical(verdictInputs(ctx, n, check?.hash ?? "none", testSha, fix?.record.fixPatch.sha256)), verdictRecord);
    if (verdictRec === undefined || verdictRec.attempt !== n || verdictRec.testSha !== testSha || verdictRec.fixSha !== fix?.record.fixPatch.sha256) {
      break;
    }
    // A verdict names the check it was made from: the check memo, or, when there was nothing to check, a capped check.
    const usesCheck = check === undefined ? verdictRec.check.capped && verdictRec.decision.capped : recordHash(verdictRec.check) === check.hash;
    if (!usesCheck || verdictRec.decision.attempt !== n) {
      break;
    }
    verdicts.push({ record: verdictRec, hash: recordHash(verdictRec) });
    if (isTerminalDecision(verdictRec.decision)) {
      break;
    }
  }
  return { baseSha, reportHash, reproduce, fixes, checks, verdicts, testSha };
}

function patchOk(sig: { readonly sha256: string } | undefined, file: string): boolean {
  return sig === undefined || patchSha(file) === sig.sha256;
}

/** The rules, the flags and the verdict of a check agree with each other: no hand-made "accepted". */
function checkConsistent(check: CheckRecord): boolean {
  const accepted = check.verdict.accepted;
  return check.verdict.attempt === check.attempt && !check.capped && accepted === check.rulesPassed && (check.reviewInput !== undefined) === check.rulesPassed && (!check.rulesPassed || check.reviewInput?.startsWith(`PBM-ATTEMPT: ${check.attempt}\n`) === true);
}

/** The check a verdict is read against when an attempt had nothing to check. */
export function cappedCheckOf(attempt: number): CheckRecord {
  return {
    attempt: Math.max(1, attempt),
    rulesPassed: false,
    capped: true,
    verdict: { accepted: false, attempt: attempt, rules: [], reason: "nothing to check", redOutput: "", counts: { baselinePassed: 0, afterPassed: 0, newTests: 0 } },
  };
}

/** The attempt the next fix, check and verdict are about: the first without a verdict, or the last one if it ended the loop. */
export function currentAttempt(disk: BugDisk): number {
  const last = disk.verdicts[disk.verdicts.length - 1];
  return last !== undefined && isTerminalDecision(last.record.decision) ? disk.verdicts.length : disk.verdicts.length + 1;
}

/** Vetoes counted by the verdicts of the attempts before `attempt`. */
export function vetoesBefore(disk: BugDisk, attempt: number): number {
  return disk.verdicts.slice(0, attempt - 1).filter((v) => v.record.decision.vetoed).length;
}
