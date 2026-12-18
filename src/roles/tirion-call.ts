import type { PbmConfig } from "../config/schema.js";
import { logCapOnce, readEvents } from "../log/events.js";
import { committedUsd } from "../agents/provider.js";
import { perBugLimits, remainingUsd } from "../night/caps.js";
import type { PatchRef } from "../ports/git.js";
import type { TirionRequest, TirionResult } from "../ports/tirion.js";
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

const REASON_MAX_CHARS = 300;

function oneLine(text: string): string {
  let out = "";
  let space = false;
  for (const ch of text) {
    if (ch === " " || ch === "\n" || ch === "\r" || ch === "\t") {
      space = out !== "";
    } else {
      out += space ? ` ${ch}` : ch;
      space = false;
    }
    if (out.length > REASON_MAX_CHARS) {
      break;
    }
  }
  return out.slice(0, REASON_MAX_CHARS);
}

function wordOf(token: string): string {
  let start = 0;
  let end = token.length;
  const edge = "\"'`()[]{}:,;=";
  while (start < end && edge.includes(token.charAt(start))) {
    start += 1;
  }
  while (end > start && edge.includes(token.charAt(end - 1))) {
    end -= 1;
  }
  return token.slice(start, end);
}

/** The tool a permission request named in the stderr tail (`tool shell`, `tool=shell`, `tool: "shell"`, `permission: shell, denied ...`), or undefined. */
function permissionTool(stderrTail: string): string | undefined {
  for (const line of stderrTail.split("\n")) {
    if (!line.toLowerCase().includes("permission")) {
      continue;
    }
    const tokens = line.split(" ").filter((token) => token !== "");
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? "";
      const lower = token.toLowerCase();
      if (lower === "permission:") {
        // `permission: shell, denied under fail-on-ask: ...`
        const named = wordOf(tokens[i + 1] ?? "");
        if (named !== "" && named.length <= 60) {
          return named;
        }
      }
      if (!lower.startsWith("tool")) {
        continue;
      }
      const rest = wordOf(token.slice(4));
      const name = rest !== "" ? rest : wordOf(tokens[i + 1] ?? "");
      if (name !== "" && name.length <= 60) {
        return name;
      }
    }
  }
  return undefined;
}

/**
 * Why a call that did not end well did not, in one line of at most 300 characters (SPEC 10.2): Tirion's own error string, or for
 * a permission request (`fail-on-ask` ends the run) the plain words and, if stderr has it, the tool. Both inputs are redacted.
 * undefined for a call that went well.
 */
export function describeTirionReason(result: Pick<TirionResult, "status" | "exitCode" | "reason" | "stderrTail" | "outcome">, role?: TirionRequest["role"]): string | undefined {
  if (result.status === "ok") {
    if (result.exitCode === 1 && result.outcome === "incomplete") {
      return role === "reproducer" ? "ended with a failing check, which is the reproducer's job" : "ended with a check that still fails";
    }
    return undefined;
  }
  const evidence = `${result.reason ?? ""}\n${result.stderrTail}`.toLowerCase();
  if (evidence.includes("permission") || evidence.includes("approval")) {
    const tool = permissionTool(result.stderrTail);
    return `stopped: it asked for a permission${tool === undefined ? "" : ` (tool: ${tool})`}`;
  }
  const said = oneLine(result.reason ?? "");
  return said !== "" ? said : `exit code ${result.exitCode}`;
}

/** A tool name that is safe to say in a prompt and in the report: `[a-z0-9_-]`, at most 40 characters; anything else is left out. */
export function safeToolName(name: string | undefined): string | undefined {
  if (name === undefined || name === "" || name.length > 40) {
    return undefined;
  }
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    const ok = (code >= 48 && code <= 57) || (code >= 97 && code <= 122) || code === 95 || code === 45;
    if (!ok) {
      return undefined;
    }
  }
  return name;
}

/** The run was stopped because it asked for a permission (`fail-on-ask`): not an infrastructure failure. `tool` is set only when stderr names a safe one. */
export interface AskedPermission {
  readonly tool?: string;
}

function askedPermission(result: Pick<TirionResult, "status" | "reason" | "stderrTail">): AskedPermission | undefined {
  if (result.status !== "failed") {
    return undefined;
  }
  const evidence = `${result.reason ?? ""}\n${result.stderrTail}`.toLowerCase();
  if (!evidence.includes("permission") && !evidence.includes("approval")) {
    return undefined;
  }
  const tool = safeToolName(permissionTool(result.stderrTail));
  return tool === undefined ? {} : { tool };
}

export const ASKED_REASON = "Tirion asked for a tool it may not use";

/** "Tirion asked for a tool it may not use (<name>)": the reason a bug ends with, or a fix attempt is lost with. */
export function askedReason(asked: AskedPermission): string {
  return `${ASKED_REASON}${asked.tool === undefined ? "" : ` (${asked.tool})`}`;
}

/** Tirion failed (not an outage) and left nothing to judge. Not a verdict about the bug: the bug-level failure of SPEC 9.3. */
export class TirionFailedError extends Error {
  constructor(role: string, reason: string | undefined) {
    super(`the ${role} run failed and left no change${reason === undefined ? "" : `: ${reason.slice(0, REASON_MAX_CHARS)}`}`);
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
  const limits = perBugLimits(entry, config);
  if ((entry.tirionCalls ?? 0) >= limits.calls) {
    return `${entry.tirionCalls ?? 0} of ${limits.calls} Tirion calls for this bug are used`;
  }
  if (limits.since !== undefined && !(nowMs - Date.parse(limits.since) < config.night.maxMinutesPerBug * 60_000)) {
    return `bug time cap: ${config.night.maxMinutesPerBug} minutes`;
  }
  const spent = committedUsd(ledger);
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
  | {
      readonly kind: "done";
      readonly patch: PatchRef;
      readonly tirion?: TirionInfo;
      readonly reused: boolean;
      /** Set when the run was stopped because it asked for a permission and left no change: the caller decides what that means. */
      readonly asked?: AskedPermission;
      /** Tirion's final answer (outside text), for a run that was made now. */
      readonly answer?: string;
    };

function infoOf(result: TirionResult): TirionInfo {
  return { status: result.status, exitCode: result.exitCode, sessionId: result.sessionId, ...(result.costUsd === undefined ? {} : { costUsd: result.costUsd }) };
}

/**
 * Puts the cost of a call that ended into the ledger, once for each session id: the record of a finished call is written before
 * this, so a kill in between is repaired by doing it again, and doing it again never counts a call twice (SPEC 6.3). In the
 * same write the call's reservation (`reservedKey`) is replaced by the measured cost; a call whose cost was not measured keeps
 * its reservation, so it stays counted at its cap.
 */
function countSpend(ctx: StepContext, sessionId: string, costUsd: number | undefined, unmeasured: number, reservedKey: string): Promise<Ledger> {
  return ctx.ledger.update((ledger) => {
    if (ledger.counters.tirionPaid?.includes(sessionId) === true) {
      return ledger;
    }
    const reserved = ledger.counters.tirionReserved;
    const settled = costUsd !== undefined && reserved !== undefined ? Object.fromEntries(Object.entries(reserved).filter(([key]) => key !== reservedKey)) : reserved;
    return {
      ...ledger,
      counters: {
        ...ledger.counters,
        ...(settled === undefined ? {} : { tirionReserved: settled }),
        tirionPaid: [...(ledger.counters.tirionPaid ?? []), sessionId],
        spendUsd: { ...ledger.counters.spendUsd, tirion: ledger.counters.spendUsd.tirion + (costUsd ?? 0), tirionUnmeasuredCalls: ledger.counters.spendUsd.tirionUnmeasuredCalls + unmeasured },
      },
    };
  });
}

/** `tirion.finished` for a call that finished while no process was there to log it, unless the log has it already (`recovered: true`, SPEC 10.2). */
function logFinishedLate(ctx: StepContext, spec: WorkSpec, info: TirionInfo): void {
  let finishedAfterStart = false;
  for (const event of readEvents(ctx.events.file)) {
    if (event.bugKey !== ctx.key || event.attempt !== spec.attempt || (event.data as { role?: unknown }).role !== spec.role) {
      continue;
    }
    if (event.type === "tirion.started") {
      finishedAfterStart = false;
    } else if (event.type === "tirion.finished") {
      finishedAfterStart = true;
    }
  }
  if (!finishedAfterStart) {
    ctx.events.append("tirion.finished", { role: spec.role, status: info.status, exitCode: info.exitCode, tries: 1, waitedMs: 0, ...(info.costUsd === undefined ? {} : { costUsd: info.costUsd }), recovered: true }, { bugKey: ctx.key, attempt: spec.attempt });
  }
}

/**
 * One Tirion role call and the patch it leaves. What Tirion says (exit code, text, claimed files) decides nothing
 * here: the worktree is diffed, whatever the status, and the rules judge the diff. Exceptions: an outage (exit 75
 * after the retry budget) and a run that failed and changed nothing are thrown, never turned into a verdict.
 */
export async function produce(ctx: StepContext, spec: WorkSpec): Promise<WorkOutcome> {
  const doneHash = hashCanonical(spec.doneInputs);
  const doneId = { step: `tirion-${spec.role}`, attempt: spec.attempt };
  const counted = (await ctx.ledger.load(ctx.nightId))?.counters.tirionCalls ?? 0;
  // The reservation of the call the ledger counted last: the only one a finished record or an adopted result can belong to.
  const lastKey = String(counted * 100 + 1);
  const done = readRecord(ctx, spec.doneFile, doneId, doneHash, tirionDoneRecord);
  if (done !== undefined) {
    // A run of Tirion finished and was paid for, and the process died before the patch was written. Its worktree is
    // read again; if it no longer holds a change (it was lost or cleaned), the work is done again from the start.
    try {
      ctx.tirion.release?.(spec.worktree);
      const patch = await ctx.git.diffToPatch(spec.worktree, spec.patchFile);
      if (patch.files.length > 0) {
        const info: TirionInfo = { status: done.status, exitCode: 0, sessionId: done.sessionId, ...(done.costUsd === undefined ? {} : { costUsd: done.costUsd }) };
        await countSpend(ctx, done.sessionId, done.costUsd, done.costUsd === undefined ? 1 : 0, lastKey);
        logFinishedLate(ctx, spec, info);
        return { kind: "done", patch, reused: true, tirion: info };
      }
    } catch {
      // fall through: redo
    }
  }

  // A call that ran to its end while this process was killed has left its result file and its changes in the worktree: it
  // was paid for, so it is kept. Only the call the ledger counted last can be one (its session ids are the ones that start at
  // `calls * 100 + 1`), and only a success whose worktree still holds a change.
  if (counted > 0 && ctx.tirion.adopt !== undefined) {
    const found = ctx.tirion.adopt({ role: spec.role, bugKey: ctx.key, attempt: spec.attempt, worktree: spec.worktree, prompt: "", timeoutMs: 0 }, counted * 100 + 1);
    if (found !== undefined) {
      try {
        ctx.tirion.release?.(spec.worktree);
        const patch = await ctx.git.diffToPatch(spec.worktree, spec.patchFile);
        if (patch.files.length > 0) {
          await writeRecord(ctx, spec.doneFile, doneId, doneHash, { sessionId: found.sessionId, status: found.status, ...(found.costUsd === undefined ? {} : { costUsd: found.costUsd }) });
          await countSpend(ctx, found.sessionId, found.costUsd, found.unmeasuredTries, lastKey);
          logFinishedLate(ctx, spec, infoOf(found));
          return { kind: "done", patch, reused: true, tirion: infoOf(found) };
        }
      } catch {
        // fall through: the call is made again
      }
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
    // The cost cap the call is given (TIRION_SESSION_COST_CAP_USD), saved with the count: a kill cannot lose it.
    const reservedUsd = Math.min(ctx.config.tirion.maxUsdPerCall, remainingUsd(ledger, ctx.config));
    return {
      ...ledger,
      counters: {
        ...ledger.counters,
        tirionCalls: ledger.counters.tirionCalls + 1,
        tirionReserved: { ...ledger.counters.tirionReserved, [String((ledger.counters.tirionCalls + 1) * 100 + 1)]: reservedUsd },
      },
      bugs: { ...ledger.bugs, [ctx.key]: { ...entry, tirionCalls: (entry.tirionCalls ?? 0) + 1, startedAt: entry.startedAt ?? ctx.clock.now().toISOString() } },
    };
  });
  if (capped !== undefined) {
    logCapOnce(ctx.events, "tirion", capped, { bugKey: ctx.key, attempt: spec.attempt });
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
  const reasonLine = describeTirionReason(result, spec.role);
  ctx.events.append("tirion.finished", { role: spec.role, status: result.status, exitCode: result.exitCode, tries: result.tries, waitedMs: result.waitedMs, ...(result.costUsd === undefined ? {} : { costUsd: result.costUsd }), ...(result.outcome === undefined ? {} : { outcome: result.outcome }), ...(reasonLine === undefined ? {} : { reason: reasonLine }) }, { bugKey: ctx.key, attempt: spec.attempt });
  if (result.status === "retryable") {
    await countSpend(ctx, result.sessionId, result.costUsd, result.unmeasuredTries, String(firstTry));
    throw new TirionOutageError(result.reason, result.tries, result.waitedMs);
  }
  if (result.status === "cancelled") {
    await countSpend(ctx, result.sessionId, result.costUsd, result.unmeasuredTries, String(firstTry));
    throw new Error(`the ${spec.role} run was cancelled`);
  }
  // The record of a finished call first, then its cost: a kill between the two is repaired by the next run (`countSpend` is
  // once for each session), whereas the other way round the call would be made, and paid for, again.
  await writeRecord(ctx, spec.doneFile, doneId, doneHash, { sessionId: result.sessionId, status: result.status, ...(result.costUsd === undefined ? {} : { costUsd: result.costUsd }) });
  await countSpend(ctx, result.sessionId, result.costUsd, result.unmeasuredTries, String(firstTry));
  ctx.tirion.release?.(spec.worktree);
  const patch = await ctx.git.diffToPatch(spec.worktree, spec.patchFile);
  if (patch.files.length === 0 && result.status === "failed") {
    const asked = askedPermission(result);
    if (asked === undefined) {
      throw new TirionFailedError(spec.role, reasonLine);
    }
    return { kind: "done", patch, tirion: infoOf(result), reused: false, asked, answer: result.finalText.text };
  }
  return { kind: "done", patch, tirion: infoOf(result), reused: false, answer: result.finalText.text };
}
