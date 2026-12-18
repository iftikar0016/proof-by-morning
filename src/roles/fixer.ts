import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanText } from "../proof/vitest-json.js";
import { hashCanonical } from "../state/hash.js";
import { bugOf, entryOf, logStep, settle } from "./context.js";
import type { StepContext } from "./context.js";
import { fixerPrompt } from "./prompts.js";
import type { PreviousAttempt } from "./prompts.js";
import { currentAttempt, fixInputs, isTerminalDecision, loadBugDisk, writeCapReason, writeRecord } from "./records.js";
import type { BugDisk, FixRecord } from "./records.js";
import { askedReason, produce } from "./tirion-call.js";

/** What the `fix` step hands on (SPEC 5.2). */
export interface FixOutput {
  readonly attempt: number;
  readonly capped: boolean;
  readonly reason?: string;
  readonly fixPatch?: { readonly path: string; readonly sha256: string; readonly files: readonly string[] };
}

export function fixOutput(ctx: StepContext, record: FixRecord): FixOutput {
  return { attempt: record.attempt, capped: false, ...(record.reason === undefined ? {} : { reason: record.reason }), fixPatch: { path: ctx.layout.fixPatch(record.attempt), ...record.fixPatch } };
}

const MAX_TEST_FILE_BYTES = 64 * 1024;

function readTestFile(worktree: string, path: string): { path: string; text: string } | undefined {
  try {
    const full = join(worktree, path);
    const stat = lstatSync(full);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_TEST_FILE_BYTES) {
      return undefined;
    }
    return { path, text: cleanText(readFileSync(full, "utf8")) };
  } catch {
    return undefined;
  }
}

/** What the attempts before `attempt` left: rule results, veto and the reviewer's note, all read back from their verdict memos. */
function previousAttempts(disk: BugDisk, attempt: number): PreviousAttempt[] {
  return disk.verdicts.slice(0, attempt - 1).map((v) => ({
    attempt: v.record.attempt,
    rules: v.record.check.verdict.rules,
    vetoed: v.record.decision.vetoed,
    redOutput: v.record.check.verdict.redOutput,
    reason: v.record.decision.reason,
    ...(v.record.decision.reviewerNote === undefined ? {} : { reviewerNote: v.record.decision.reviewerNote }),
  }));
}

/**
 * SPEC 6.3 `fix` attempt n: the attempt number comes from the verdicts on disk, so a step that runs again gets the
 * same number. Memo check, fresh worktree with `test.patch` applied and committed (so that the diff is only the fix),
 * Tirion with the fixer prompt (earlier rule results and the reviewer's veto reasons inside the untrusted frame), the
 * worktree's diff as `fix-a<n>.patch`. A fix that changes nothing, or changes tests, is not stopped here: the Skeptic
 * rejects it with the rule's reason.
 */
export async function fixStep(ctx: StepContext): Promise<FixOutput> {
  const maxAttempts = ctx.config.night.maxFixAttempts;
  const disk = await loadBugDisk(ctx, maxAttempts);
  const repro = disk.reproduce?.record;
  if (repro === undefined || !repro.reproduced || repro.testPatch === undefined || disk.testSha === undefined) {
    throw new Error("cannot fix: there is no valid reproduction of this bug on disk");
  }
  const attempt = currentAttempt(disk);
  const finished = logStep(ctx, "fix", attempt);
  const memo = disk.fixes.get(attempt);
  if (memo !== undefined) {
    await settle(ctx, "fixing", undefined, attempt);
    finished({ memo: true });
    return fixOutput(ctx, memo.record);
  }
  const last = disk.verdicts[disk.verdicts.length - 1];
  if (last !== undefined && isTerminalDecision(last.record.decision)) {
    finished({ capped: true });
    return { attempt, capped: true, reason: `attempt ${attempt} was already decided: ${last.record.decision.reason}` };
  }
  if (attempt > maxAttempts) {
    finished({ capped: true });
    return { attempt, capped: true, reason: `all ${maxAttempts} fix attempts are used` };
  }

  await settle(ctx, "fixing", undefined, attempt);
  await ctx.ledger.update((ledger) => {
    const entry = entryOf(ledger, ctx.key);
    return entry.attempts >= attempt ? ledger : { ...ledger, bugs: { ...ledger.bugs, [ctx.key]: { ...entry, attempts: attempt } } };
  });
  const ledger = await ctx.ledger.load(ctx.nightId);
  if (ledger === undefined) {
    throw new Error(`night ${ctx.nightId} has no ledger`);
  }
  const { report } = bugOf(ledger, ctx.key);
  const worktree = ctx.layout.worktree(`a${attempt}`);
  const testFiles: { path: string; text: string }[] = [];
  const outcome = await produce(ctx, {
    role: "fixer",
    attempt,
    worktree,
    patchFile: ctx.layout.fixPatch(attempt),
    prepare: async () => {
      await ctx.git.freshWorktree(worktree, disk.baseSha);
      await ctx.git.applyPatch(worktree, ctx.layout.testPatch);
      await ctx.git.commit(worktree, "test patch (Proof by Morning)", ledger.startedAt);
    },
    prompt: () => {
      for (const path of repro.testPatch?.files ?? []) {
        const file = readTestFile(worktree, path);
        if (file !== undefined) {
          testFiles.push(file);
        }
      }
      return fixerPrompt({ report, attempt, testFiles, previous: previousAttempts(disk, attempt) });
    },
    doneFile: ctx.layout.memo(`tirion-fixer-a${attempt}`),
    doneInputs: { ...(fixInputs(ctx, disk.baseSha, attempt, disk.testSha, disk.verdicts.map((v) => v.hash), disk.reportHash) as object), role: "fixer" },
  });
  if (outcome.kind === "capped") {
    const reason = `a cap was hit before the fixer could run: ${outcome.reason}`;
    await writeCapReason(ctx, attempt, reason);
    finished({ capped: true });
    return { attempt, capped: true, reason };
  }
  const record: FixRecord = {
    attempt,
    capped: false,
    // A run stopped for asking a permission is a failed attempt like a fix that changed nothing, with its own reason.
    ...(outcome.asked !== undefined ? { reason: askedReason(outcome.asked) } : outcome.patch.files.length === 0 ? { reason: "the fixer changed nothing" } : {}),
    fixPatch: { sha256: outcome.patch.sha256, files: [...outcome.patch.files] },
    ...(outcome.tirion === undefined ? {} : { tirion: outcome.tirion }),
  };
  await writeRecord(ctx, ctx.layout.memo(`fix-a${attempt}`), { step: "fix", attempt }, hashCanonical(fixInputs(ctx, disk.baseSha, attempt, disk.testSha, disk.verdicts.map((v) => v.hash), disk.reportHash)), record);
  finished({ memo: false, files: record.fixPatch.files.length });
  return fixOutput(ctx, record);
}
