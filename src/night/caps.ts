import { committedUsd } from "../agents/provider.js";
import type { PbmConfig } from "../config/schema.js";
import type { BugLedgerEntry, Ledger } from "../types.js";

/**
 * Why no new bug may start now (SPEC 9.1), or undefined: the night's deadline, `night.maxHours`, the night's Tirion calls and
 * the night's money (agents and Tirion together, with the worst case of every model call still under way). Pure: a time that
 * cannot be read counts as "over". The caps that belong to one bug or one call are checked where the call is made.
 */
export function nightCapReason(ledger: Ledger, config: Pick<PbmConfig, "night" | "tirion" | "spend">, nowMs: number): string | undefined {
  if (!(nowMs < Date.parse(ledger.deadlineAt))) {
    return "the night deadline has passed";
  }
  if (!(nowMs < Date.parse(ledger.startedAt) + config.night.maxHours * 3_600_000)) {
    return "the night has run for night.maxHours";
  }
  if (ledger.counters.tirionCalls >= config.tirion.maxCallsPerNight) {
    return `${ledger.counters.tirionCalls} of ${config.tirion.maxCallsPerNight} Tirion calls for the night are used`;
  }
  const spent = committedUsd(ledger);
  if (!(spent < config.spend.maxUsdPerNight)) {
    return `spend cap: $${spent.toFixed(2)} of $${config.spend.maxUsdPerNight}`;
  }
  return undefined;
}

/**
 * The per-bug limits of one bug (`tirion.maxCallsPerBug`, `night.maxFixAttempts`, `night.maxMinutesPerBug`). A bug in its second pass
 * (SPEC 5.1) gets exactly this extra and no more, and the night's caps stay as they are:
 * - `reproduce` (no failing test): the reproduce step and its fix attempts start again, so the bug gets a whole `maxCallsPerBug` of
 *   Tirion calls counted from `callsAtStart`, the same `maxFixAttempts` (it has used none), and `maxMinutesPerBug` minutes from `beganAt`;
 * - `fix` (the failing test is kept): ONE more fix attempt, and `maxMinutesPerBug` minutes from `beganAt`. Its calls are the attempt's
 *   one call plus one for a call a kill lost (a call is counted before it starts): the attempt limit, not the call limit, is what
 *   keeps it to one more fixer run, as no reproducer runs.
 *   (A reproduce pass has the same slack inside its whole `maxCallsPerBug`.)
 */
export function perBugLimits(entry: Pick<BugLedgerEntry, "secondPass" | "startedAt">, config: Pick<PbmConfig, "night" | "tirion">): { readonly calls: number; readonly attempts: number; readonly since: string | undefined } {
  const second = entry.secondPass;
  if (second === undefined) {
    return { calls: config.tirion.maxCallsPerBug, attempts: config.night.maxFixAttempts, since: entry.startedAt };
  }
  const fix = second.kind === "fix";
  return {
    calls: second.callsAtStart + (fix ? 2 : config.tirion.maxCallsPerBug),
    attempts: config.night.maxFixAttempts + (fix ? 1 : 0),
    since: second.beganAt,
  };
}

/** Dollars the night has left, never zero (a cap of 0 might mean "no cap" to Tirion): what Tirion's own cost cap is lowered to. */
export function remainingUsd(ledger: Ledger | undefined, config: Pick<PbmConfig, "spend">, exceptTirionKey?: string): number {
  if (ledger === undefined) {
    return config.spend.maxUsdPerNight;
  }
  const spent = committedUsd(ledger, exceptTirionKey === undefined ? {} : { exceptTirionKey });
  const left = config.spend.maxUsdPerNight - spent;
  return Number.isFinite(left) && left > 0.0001 ? left : 0.0001;
}

/** The first moment after `from` at which the local clock reads `hhmm` ("06:30"). */
export function nextLocalTime(from: Date, hhmm: string): Date {
  const [hours, minutes] = hhmm.split(":").map(Number);
  const candidate = new Date(from.getTime());
  candidate.setHours(hours ?? 0, minutes ?? 0, 0, 0);
  if (candidate.getTime() <= from.getTime()) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate;
}
