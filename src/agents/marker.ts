import { strictJsonObject } from "./schemas.js";

/**
 * The text the metering wrapper returns instead of an answer it cannot use (SPEC 5.7 step 4). It is our own text: if a
 * model ever wrote it, the result is still a non-pass, because every reader treats it as "no usable answer".
 */
export const UNUSABLE_REASONS = ["refusal", "cut_off", "invalid", "stale", "rejected", "capped"] as const;
export type UnusableReason = (typeof UNUSABLE_REASONS)[number];

export function unusableMarker(reason: UnusableReason): string {
  return JSON.stringify({ pbmUnusable: reason });
}

/**
 * The reason if `text` is, as a whole, one JSON object that is the marker (or carries the marker key at all), else
 * undefined. A marker with a reason this code does not know counts as `invalid`. The wrapper's marker is exactly that
 * object, so a marker inside other text is not one.
 */
export function readUnusableMarker(text: string): UnusableReason | undefined {
  const found = strictJsonObject(text).value;
  if (found === undefined || !Object.hasOwn(found, "pbmUnusable")) {
    return undefined;
  }
  const reason = found["pbmUnusable"];
  return UNUSABLE_REASONS.find((r) => r === reason) ?? "invalid";
}
