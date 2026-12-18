import { readFileSync, rmSync } from "node:fs";
import { PatchDoesNotApplyError } from "../ports/git.js";
import { newTests, p0, p1 } from "../proof/rules.js";
import { BaselineNotGreenError } from "./errors.js";
import { checkTestPatch, patchPaths } from "../proof/tamper.js";
import { cleanText } from "../proof/vitest-json.js";
import { compareCodeUnits } from "../util/compare.js";
import { bugOf, entryOf, logStep, settle } from "./context.js";
import type { StepContext } from "./context.js";
import { reproducerPrompt } from "./prompts.js";
import { loadBugDisk, patchSha, reproduceInputs, tamperOf, writeRecord } from "./records.js";
import type { ReproduceRecord } from "./records.js";
import { askedReason, produce } from "./tirion-call.js";
import { hashCanonical } from "../state/hash.js";

/** What the `reproduce` step hands on (SPEC 5.2). */
export interface ReproduceOutput {
  readonly reproduced: boolean;
  readonly capped: boolean;
  readonly reason: string;
  readonly testPatch?: { readonly path: string; readonly sha256: string; readonly files: readonly string[] };
}

export function reproduceOutput(ctx: StepContext, record: ReproduceRecord): ReproduceOutput {
  return {
    reproduced: record.reproduced,
    capped: record.capped,
    reason: record.reason,
    ...(record.testPatch === undefined ? {} : { testPatch: { path: ctx.layout.testPatch, ...record.testPatch } }),
  };
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = [...new Set(a)].sort(compareCodeUnits);
  const right = [...new Set(b)].sort(compareCodeUnits);
  return left.length === right.length && left.every((value, i) => value === right[i]);
}

const ANSWER_KEPT_CHARS = 2000;

const short = (error: unknown): string => (error instanceof Error ? error.message.slice(0, 160) : "unknown error");

/**
 * SPEC 6.3 `reproduce`: memo check, fresh worktree at `baseSha`, Tirion with the reproducer prompt, the worktree's diff
 * as `test.patch`, the tamper check of 7.2 for a test-only change, and P1 (red before the fix) on a fresh worktree.
 * A reproducer that wrote nothing, edited more than tests, or wrote a test that is not red by assertion ends the step
 * with `reproduced: false` and a reason; Tirion's own words decide nothing.
 */
export async function reproduceStep(ctx: StepContext): Promise<ReproduceOutput> {
  const finished = logStep(ctx, "reproduce");
  const disk = await loadBugDisk(ctx, ctx.config.night.maxFixAttempts);
  const memo = disk.reproduce?.record ?? undefined;
  if (memo !== undefined) {
    if (memo.reproduced) {
      await settle(ctx, "reproduced");
    }
    finished({ memo: true, reproduced: memo.reproduced });
    return reproduceOutput(ctx, memo);
  }
  await settle(ctx, "reproducing");
  const ledger = await ctx.ledger.load(ctx.nightId);
  if (ledger === undefined) {
    throw new Error(`night ${ctx.nightId} has no ledger`);
  }
  const { report } = bugOf(ledger, ctx.key);
  const baseSha = disk.baseSha;
  const worktree = ctx.layout.worktree("repro");
  const second = entryOf(ledger, ctx.key).secondPass;
  const secondNote = second?.kind === "reproduce" ? { answer: second.earlierAnswer } : undefined;
  const run = (asked: { tool?: string } | undefined): ReturnType<typeof produce> =>
    produce(ctx, {
      role: "reproducer",
      attempt: 0,
      worktree,
      patchFile: ctx.layout.testPatch,
      prepare: () => ctx.git.freshWorktree(worktree, baseSha),
      prompt: () =>
        reproducerPrompt(report, ctx.config.target.testGlobs, {
          ...(asked === undefined ? {} : { asked }),
          ...(secondNote === undefined ? {} : { secondPass: secondNote.answer === undefined ? {} : { answer: secondNote.answer } }),
        }),
      doneFile: ctx.layout.memo("tirion-reproducer"),
      doneInputs: { ...(reproduceInputs(ctx, baseSha, disk.reportHash) as object), role: "reproducer" },
    });
  let outcome = await run(undefined);
  // A run stopped for asking a permission is no infrastructure failure: once more at once with a line of ours, then the bug ends.
  if (outcome.kind === "done" && outcome.asked !== undefined) {
    outcome = await run(outcome.asked);
  }

  let record: ReproduceRecord;
  if (outcome.kind === "capped") {
    record = { reproduced: false, capped: true, reason: `a cap was hit before the reproducer could run: ${outcome.reason}` };
  } else if (outcome.asked !== undefined) {
    record = { reproduced: false, capped: false, reason: askedReason(outcome.asked) };
  } else {
    record = await judge(ctx, outcome.patch, baseSha);
  }
  if (outcome.kind === "done" && outcome.answer !== undefined && outcome.answer !== "") {
    const kept = (ctx.redact?.(outcome.answer) ?? outcome.answer).slice(0, ANSWER_KEPT_CHARS);
    record = { ...record, answer: kept };
  }
  if (!record.reproduced) {
    // A test patch that was not accepted is not left lying around next to the memo.
    rmSync(ctx.layout.testPatch, { force: true });
  }
  await writeRecord(ctx, ctx.layout.memo("reproduce"), { step: "reproduce", attempt: 0 }, hashCanonical(reproduceInputs(ctx, baseSha, disk.reportHash)), record);
  if (record.reproduced) {
    await settle(ctx, "reproduced");
  }
  finished({ memo: false, reproduced: record.reproduced, capped: record.capped });
  return reproduceOutput(ctx, record);
}

async function judge(ctx: StepContext, patch: { readonly path: string; readonly sha256: string; readonly files: readonly string[] }, baseSha: string): Promise<ReproduceRecord> {
  const no = (reason: string): ReproduceRecord => ({ reproduced: false, capped: false, reason });
  if (patch.files.length === 0) {
    return no("the reproducer wrote no test: the worktree has no change");
  }
  if (patchSha(patch.path) !== patch.sha256) {
    return no("the test patch could not be read back");
  }
  const text = readFileSync(patch.path, "utf8");
  const listed = patchPaths(text);
  if (listed === undefined || !sameSet(listed, patch.files)) {
    return no("P4: the test patch changed other files than it lists, or could not be read to the end");
  }
  const violations = checkTestPatch(patch.files, text, tamperOf(ctx));
  if (violations.length > 0) {
    const first = violations[0];
    return no(`P4: ${first?.message ?? "tampering"}${violations.length > 1 ? ` (and ${violations.length - 1} more)` : ""}`);
  }
  const baseline = await ctx.baseline();
  const zero = p0(baseline);
  if (!zero.pass) {
    throw new BaselineNotGreenError(zero.detail);
  }
  // P1 on a fresh worktree with only the test patch applied, so nothing Tirion left behind is in it.
  const proof = ctx.layout.worktree("proof");
  await ctx.git.freshWorktree(proof, baseSha);
  try {
    await ctx.git.applyPatch(proof, patch.path);
  } catch (error) {
    // Only git's own word that the patch does not fit; a full disk or a broken git is thrown, never "not reproduced".
    if (error instanceof PatchDoesNotApplyError) {
      return no(`P1: the test patch does not apply to ${baseSha.slice(0, 12)}: ${short(error)}`);
    }
    throw error;
  }
  const run = await ctx.testbox.run(proof, { only: patch.files, timeoutMs: ctx.config.sandbox.testTimeoutMinutes * 60_000 });
  const one = p1(run, newTests(patch.files, run, baseline), patch.files);
  if (!one.pass) {
    return no(`P1: ${one.detail}`);
  }
  return { reproduced: true, capped: false, reason: one.detail, testPatch: { sha256: patch.sha256, files: [...patch.files] }, redOutput: cleanText(one.evidence ?? "").slice(0, 2048) };
}
