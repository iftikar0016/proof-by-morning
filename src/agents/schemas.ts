import { z } from "zod";
import type { BugKey } from "../types.js";

// SPEC 5.7. Limits are checked, not applied: an over-long field makes the whole answer invalid, so a model
// cannot get more text through than the limits allow, and a reviewer answer that does not fit is not a pass.

const bugKey = z.string().regex(/^(gh-[1-9]\d{0,14}|sq-[A-Za-z0-9_-]{1,100})$/, "not a bug key");

export const triageOutputSchema = z.object({
  duplicates: z.array(z.array(bugKey).min(2).max(50)).max(100),
  severity: z.record(bugKey, z.enum(["high", "medium", "low"])),
  notes: z.record(bugKey, z.string().max(200)).default({}),
  // Lenient on purpose: an unknown or missing kind counts as "bug", and the reason is cut to 15 words by the code.
  kinds: z.record(bugKey, z.object({ kind: z.string().max(60).optional(), reason: z.string().max(1000).optional() })).default({}),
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
  /** "bug", "feature", "question", "elsewhere" or "spam" for each key, with a short reason. Untrusted; anything but "bug" only moves a bug behind the bugs. */
  readonly kinds: Readonly<Record<BugKey, { readonly kind?: string; readonly reason?: string }>>;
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

/** Why a strict reading failed, on top of the reasons of the lenient one. */
export type StrictFailure = ParseFailure | "extra_text" | "duplicate_key";
export type StrictParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: StrictFailure };

/** The keys of the top-level object in `json` (already known to parse), decoded, in order. */
function topLevelKeys(json: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let expectKey = false;
  let i = 0;
  while (i < json.length) {
    const ch = json[i];
    if (ch === '"') {
      let end = i + 1;
      while (json[end] !== '"') {
        end += json[end] === "\\" ? 2 : 1;
      }
      if (depth === 1 && expectKey) {
        keys.push(JSON.parse(json.slice(i, end + 1)) as string);
        expectKey = false;
      }
      i = end + 1;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth += 1;
      expectKey = ch === "{" && depth === 1;
    } else if (ch === "}" || ch === "]") {
      depth -= 1;
    } else if (ch === "," && depth === 1) {
      expectKey = true;
    }
    i += 1;
  }
  return keys;
}

const FENCE = /^```[A-Za-z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$/;

/**
 * The one JSON object that is the whole of `text`: white space around it and at most one surrounding code fence are
 * allowed, nothing else. Text before or after the object (a quoted answer, a second object) or a repeated key at the
 * top level makes it ambiguous, and an ambiguous answer is not read at all.
 */
export function strictJsonObject(text: string): { readonly value?: Record<string, unknown>; readonly reason?: StrictFailure } {
  let body = text.trim();
  const fenced = FENCE.exec(body);
  if (fenced !== null) {
    body = (fenced[1] ?? "").trim();
  }
  if (!body.startsWith("{")) {
    return { reason: text.includes("{") ? "extra_text" : "missing" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // Either not JSON at all, or an object followed by more text.
    return { reason: firstJsonObject(body).value === undefined ? "not_json" : "extra_text" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { reason: "not_json" };
  }
  const keys = topLevelKeys(body);
  if (new Set(keys).size !== keys.length) {
    return { reason: "duplicate_key" };
  }
  return { value: parsed as Record<string, unknown> };
}

/**
 * `parseAgentJson` for an answer that decides something: the whole text must be exactly one object (see
 * `strictJsonObject`). Used for the reviewer, whose answer can end a bug's chance of being proven.
 */
export function parseStrictAgentJson<T>(text: string, schema: z.ZodType<T>): StrictParseResult<T> {
  const found = strictJsonObject(text);
  if (found.value === undefined) {
    return { ok: false, reason: found.reason ?? "not_json" };
  }
  const checked = schema.safeParse(found.value);
  return checked.success ? { ok: true, value: checked.data } : { ok: false, reason: "schema" };
}

/**
 * Extracts the first JSON object from `text` and checks it against `schema`. Lenient: for the triage and reporter
 * agents, whose output decides nothing about acceptance.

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
