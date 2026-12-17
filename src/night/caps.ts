import { reservedAgentUsd } from "../agents/provider.js";
import type { PbmConfig } from "../config/schema.js";
import type { Ledger } from "../types.js";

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
  const spent = ledger.counters.spendUsd.agents + ledger.counters.spendUsd.tirion + reservedAgentUsd(ledger);
  if (!(spent < config.spend.maxUsdPerNight)) {
    return `spend cap: $${spent.toFixed(2)} of $${config.spend.maxUsdPerNight}`;
  }
  return undefined;
}

/** Dollars the night has left, never zero (a cap of 0 might mean "no cap" to Tirion): what Tirion's own cost cap is lowered to. */
export function remainingUsd(ledger: Ledger | undefined, config: Pick<PbmConfig, "spend">): number {
  if (ledger === undefined) {
    return config.spend.maxUsdPerNight;
  }
  const spent = ledger.counters.spendUsd.agents + ledger.counters.spendUsd.tirion + reservedAgentUsd(ledger);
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
