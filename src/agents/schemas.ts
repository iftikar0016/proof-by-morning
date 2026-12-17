import { z } from "zod";
import type { BugKey } from "../types.js";

// SPEC 5.7. Limits are checked, not applied: an over-long field makes the whole answer invalid, so a model
// cannot get more text through than the limits allow, and a reviewer answer that does not fit is not a pass.

const bugKey = z.string().regex(/^(gh-[1-9]\d{0,14}|sq-[A-Za-z0-9_-]{1,100})$/, "not a bug key");

export const triageOutputSchema = z.object({
  duplicates: z.array(z.array(bugKey).min(2).max(50)).max(100),
  severity: z.record(bugKey, z.enum(["high", "medium", "low"])),
  notes: z.record(bugKey, z.string().max(200)).default({}),
});

export const reviewerOutputSchema = z.object({
  attempt: z.number().int().min(0).max(1_000_000),
  veto: z.boolean(),
  capturesReportedBug: z.boolean(),
  specialCasesTest: z.boolean(),
  reason: z.string().max(600),
});

export const reporterOutputSchema = z.object({
  summary: z.string().max(1200),
  questions: z.array(z.object({ key: bugKey, body: z.string().max(1500) })).max(100),
});

export interface TriageOutput {
  readonly duplicates: readonly (readonly BugKey[])[];
  readonly severity: Readonly<Record<BugKey, "high" | "medium" | "low">>;
  /** One sentence each, at most 200 characters. Untrusted. */
  readonly notes: Readonly<Record<BugKey, string>>;
}

export interface ReviewerOutput {
  /** Must echo the attempt in the input (stale-answer check, SPEC 5.2). */
  readonly attempt: number;
  readonly veto: boolean;
  readonly capturesReportedBug: boolean;
  readonly specialCasesTest: boolean;
  /** At most 600 characters. Untrusted; given to the next Fixer attempt inside the untrusted frame. */
  readonly reason: string;
}

export interface ReporterOutput {
  /** At most 1200 characters; code adds the numbers. */
  readonly summary: string;
  readonly questions: readonly { readonly key: BugKey; readonly body: string }[];
}

export type ParseFailure = "missing" | "not_json" | "schema";
export type ParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: ParseFailure };

/** Most `{` positions tried before giving up, so prose full of braces cannot make this slow. */
const MAX_START_POSITIONS = 64;

/** The end index (exclusive) of the balanced `{...}` that starts at `start`, or -1. Braces in strings do not count. */
function objectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
  }
  return -1;
}

/** The first JSON object in `text`, wherever it sits (prose or a code fence around it is fine). */
export function firstJsonObject(text: string): { readonly found: boolean; readonly value?: Record<string, unknown> } {
  let from = 0;
  let tried = 0;
  let sawBrace = false;
  while (tried < MAX_START_POSITIONS) {
    const start = text.indexOf("{", from);
    if (start === -1) {
      break;
    }
    sawBrace = true;
    tried += 1;
    const end = objectEnd(text, start);
    if (end !== -1) {
      try {
        const parsed: unknown = JSON.parse(text.slice(start, end));
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          return { found: true, value: parsed as Record<string, unknown> };
        }
      } catch {
        // Balanced but not JSON: go on after it, so an object inside it is not taken for the answer.
      }
      from = end;
    } else {
      from = start + 1;
    }
  }
  return { found: sawBrace };
}

/**
 * Extracts the first JSON object from `text` and checks it against `schema`.
 * `missing`: no `{` at all. `not_json`: braces, but no object that parses. `schema`: an object of the wrong shape.
 * The value is the schema's output, which holds only the fields the schema names.
 */
export function parseAgentJson<T>(text: string, schema: z.ZodType<T>): ParseResult<T> {
  const found = firstJsonObject(text);
  if (found.value === undefined) {
    return { ok: false, reason: found.found ? "not_json" : "missing" };
  }
  const checked = schema.safeParse(found.value);
  return checked.success ? { ok: true, value: checked.data } : { ok: false, reason: "schema" };
}
