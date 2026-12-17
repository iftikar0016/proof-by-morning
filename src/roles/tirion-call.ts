import type { PbmConfig } from "../config/schema.js";
import { reservedAgentUsd } from "../agents/provider.js";
import type { PatchRef } from "../ports/git.js";
import type { TirionResult } from "../ports/tirion.js";
import type { BugLedgerEntry, Ledger } from "../types.js";
import { entryOf } from "./context.js";
import type { StepContext } from "./context.js";
import { hashCanonical } from "../state/hash.js";
import { readRecord, tirionDoneRecord, writeRecord } from "./records.js";

/** Tirion could not reach its provider for the whole retry budget (exit 75). The bug is neither given up nor not reproduced: the step is run again. */
export class TirionOutageError extends Error {
  readonly tries: number;
  readonly waitedMs: number;

  constructor(reason: string | undefined, tries: number, waitedMs: number) {
    super(`Tirion's provider stayed unreachable after ${tries} try(ies) and ${Math.round(waitedMs / 1000)} s of waiting${reason === undefined ? "" : `: ${reason}`}`);
    this.name = "TirionOutageError";
    this.tries = tries;
    this.waitedMs = waitedMs;
  }
}

/** Tirion failed (not an outage) and left nothing to judge. Not a verdict about the bug: the bug-level failure of SPEC 9.3. */
export class TirionFailedError extends Error {
  constructor(role: string, reason: string | undefined) {
    super(`the ${role} run failed and left no change${reason === undefined ? "" : `: ${reason.slice(0, 300)}`}`);
    this.name = "TirionFailedError";
  }
}

/** Why no Tirion call may be started now (SPEC 9.1), or undefined. Pure; a missing or unreadable time counts as "over". */
export function tirionCapReason(ledger: Ledger, entry: BugLedgerEntry, config: Pick<PbmConfig, "night" | "tirion" | "spend">, nowMs: number): string | undefined {
  if (!(nowMs < Date.parse(ledger.deadlineAt))) {
    return "the night deadline has passed";
  }
  if (!(nowMs < Date.parse(ledger.startedAt) + config.night.maxHours * 3_600_000)) {
    return "the night has run for night.maxHours";
  }
  if (ledger.counters.tirionCalls >= config.tirion.maxCallsPerNight) {
    return `${ledger.counters.tirionCalls} of ${config.tirion.maxCallsPerNight} Tirion calls for the night are used`;
  }
  if ((entry.tirionCalls ?? 0) >= config.tirion.maxCallsPerBug) {
    return `${entry.tirionCalls ?? 0} of ${config.tirion.maxCallsPerBug} Tirion calls for this bug are used`;
  }
  if (entry.startedAt !== undefined && !(nowMs - Date.parse(entry.startedAt) < config.night.maxMinutesPerBug * 60_000)) {
    return `bug time cap: ${config.night.maxMinutesPerBug} minutes`;
  }
  const spent = ledger.counters.spendUsd.agents + ledger.counters.spendUsd.tirion + reservedAgentUsd(ledger);
  if (!(spent < config.spend.maxUsdPerNight)) {
    return `spend cap: $${spent.toFixed(2)} of $${config.spend.maxUsdPerNight}`;
  }
  return undefined;
}

export interface WorkSpec {
  readonly role: "reproducer" | "fixer";
  /** 0 for the reproducer. */
  readonly attempt: number;
  readonly worktree: string;
  readonly patchFile: string;
  /** Makes the worktree what Tirion starts from: fresh at the base, with whatever must be there. */
  readonly prepare: () => Promise<void>;
  /** Built after `prepare`, so that it can read the worktree. */
  readonly prompt: () => string;
  /** Memo of a finished Tirion run (so that a kill between the end of the run and the patch does not pay for it twice). */
  readonly doneFile: string;
  readonly doneInputs: unknown;
}

export interface TirionInfo {
  readonly status: string;
  readonly exitCode: number;
  readonly sessionId: string;
  readonly costUsd?: number;
}

export type WorkOutcome =
  | { readonly kind: "capped"; readonly reason: string }
  | { readonly kind: "done"; readonly patch: PatchRef; readonly tirion?: TirionInfo; readonly reused: boolean };

function infoOf(result: TirionResult): TirionInfo {
  return { status: result.status, exitCode: result.exitCode, sessionId: result.sessionId, ...(result.costUsd === undefined ? {} : { costUsd: result.costUsd }) };
}

/**
 * One Tirion role call and the patch it leaves. What Tirion says (exit code, text, claimed files) decides nothing
 * here: the worktree is diffed, whatever the status, and the rules judge the diff. Exceptions: an outage (exit 75
 * after the retry budget) and a run that failed and changed nothing are thrown, never turned into a verdict.
 */
export async function produce(ctx: StepContext, spec: WorkSpec): Promise<WorkOutcome> {
  const doneHash = hashCanonical(spec.doneInputs);
  const doneId = { step: `tirion-${spec.role}`, attempt: spec.attempt };
  const done = readRecord(ctx, spec.doneFile, doneId, doneHash, tirionDoneRecord);
  if (done !== undefined) {
    // A run of Tirion finished and was paid for, and the process died before the patch was written. Its worktree is
    // read again; if it no longer holds a change (it was lost or cleaned), the work is done again from the start.
    try {
      const patch = await ctx.git.diffToPatch(spec.worktree, spec.patchFile);
      if (patch.files.length > 0) {
        return { kind: "done", patch, reused: true, tirion: { status: done.status, exitCode: 0, sessionId: done.sessionId, ...(done.costUsd === undefined ? {} : { costUsd: done.costUsd }) } };
      }
    } catch {
      // fall through: redo
    }
  }

  // Count the call and check the caps in one ledger update, before anything is started (SPEC 9.1).
  let capped: string | undefined;
  const after = await ctx.ledger.update((ledger) => {
    capped = undefined;
    const entry = entryOf(ledger, ctx.key);
    capped = tirionCapReason(ledger, entry, ctx.config, ctx.clock.now().getTime());
    if (capped !== undefined) {
      return ledger;
    }
    return {
      ...ledger,
      counters: { ...ledger.counters, tirionCalls: ledger.counters.tirionCalls + 1 },
      bugs: { ...ledger.bugs, [ctx.key]: { ...entry, tirionCalls: (entry.tirionCalls ?? 0) + 1, startedAt: entry.startedAt ?? ctx.clock.now().toISOString() } },
    };
  });
  if (capped !== undefined) {
    ctx.events.append("cap.hit", { cap: "tirion", reason: capped }, { bugKey: ctx.key, attempt: spec.attempt });
    return { kind: "capped", reason: capped };
  }
  // Ranges of tries that never overlap between calls: a session id is not used twice, also after a restart.
  const firstTry = after.counters.tirionCalls * 100 + 1;

  await spec.prepare();
  ctx.events.append("tirion.started", { role: spec.role, firstTry }, { bugKey: ctx.key, attempt: spec.attempt });
  const result = await ctx.tirion.run(
    {
      role: spec.role,
      bugKey: ctx.key,
      attempt: spec.attempt,
      worktree: spec.worktree,
      prompt: spec.prompt(),
      timeoutMs: ctx.config.tirion.timeoutMinutes * 60_000,
      firstTry,
      deadlineAt: Date.parse(after.deadlineAt),
    },
    ctx.signal,
  );
  ctx.events.append("tirion.finished", { role: spec.role, status: result.status, exitCode: result.exitCode, tries: result.tries, waitedMs: result.waitedMs, ...(result.costUsd === undefined ? {} : { costUsd: result.costUsd }) }, { bugKey: ctx.key, attempt: spec.attempt });
  const unmeasured = result.unmeasuredTries;
  await ctx.ledger.update((ledger) => ({
    ...ledger,
    counters: { ...ledger.counters, spendUsd: { ...ledger.counters.spendUsd, tirion: ledger.counters.spendUsd.tirion + (result.costUsd ?? 0), tirionUnmeasuredCalls: ledger.counters.spendUsd.tirionUnmeasuredCalls + unmeasured } },
  }));
  if (result.status === "retryable") {
    throw new TirionOutageError(result.reason, result.tries, result.waitedMs);
  }
  if (result.status === "cancelled") {
    throw new Error(`the ${spec.role} run was cancelled`);
  }
  await writeRecord(ctx, spec.doneFile, doneId, doneHash, { sessionId: result.sessionId, status: result.status, ...(result.costUsd === undefined ? {} : { costUsd: result.costUsd }) });
  const patch = await ctx.git.diffToPatch(spec.worktree, spec.patchFile);
  if (patch.files.length === 0 && result.status === "failed") {
    throw new TirionFailedError(spec.role, result.reason);
  }
  return { kind: "done", patch, tirion: infoOf(result), reused: false };
}
