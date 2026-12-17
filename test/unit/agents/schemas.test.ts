import { describe, expect, it } from "vitest";
import { readUnusableMarker, unusableMarker, UNUSABLE_REASONS } from "../../../src/agents/marker.js";
import { parseAgentJson, parseStrictAgentJson, reporterOutputSchema, reviewerOutputSchema, triageOutputSchema } from "../../../src/agents/schemas.js";

const review = { attempt: 2, veto: false, capturesReportedBug: true, specialCasesTest: false, reason: "fine" };
const triage = { duplicates: [["gh-3", "gh-9"]], severity: { "gh-3": "high" }, notes: { "gh-3": "short" } };

describe("parseAgentJson", () => {
  it("reads a valid object", () => {
    expect(parseAgentJson(JSON.stringify(review), reviewerOutputSchema)).toEqual({ ok: true, value: review });
  });

  it("finds the object inside prose and a code fence", () => {
    const text = `Here is my answer:\n\`\`\`json\n${JSON.stringify(review)}\n\`\`\`\nHope that helps {really}.`;
    expect(parseAgentJson(text, reviewerOutputSchema)).toEqual({ ok: true, value: review });
  });

  it("takes the first of two objects", () => {
    const other = { ...review, veto: true };
    expect(parseAgentJson(`${JSON.stringify(review)} and ${JSON.stringify(other)}`, reviewerOutputSchema)).toEqual({ ok: true, value: review });
  });

  it("is not fooled by braces and quotes inside strings", () => {
    const tricky = { ...review, reason: 'a } brace, a " quote and a \\ backslash {' };
    expect(parseAgentJson(JSON.stringify(tricky), reviewerOutputSchema)).toEqual({ ok: true, value: tricky });
  });

  it("skips prose in braces that is not JSON", () => {
    expect(parseAgentJson(`{note} ${JSON.stringify(review)}`, reviewerOutputSchema)).toEqual({ ok: true, value: review });
  });

  it("does not take an object inside a broken one for the answer", () => {
    const broken = `{"outer": 1, "inner": ${JSON.stringify(review)},}`;
    expect(parseAgentJson(broken, reviewerOutputSchema)).toEqual({ ok: false, reason: "not_json" });
  });

  it("reports missing, not_json and schema", () => {
    expect(parseAgentJson("no object here", reviewerOutputSchema)).toEqual({ ok: false, reason: "missing" });
    expect(parseAgentJson("", reviewerOutputSchema)).toEqual({ ok: false, reason: "missing" });
    expect(parseAgentJson('{"veto": tru', reviewerOutputSchema)).toEqual({ ok: false, reason: "not_json" });
    expect(parseAgentJson("[1,2,3] {", reviewerOutputSchema)).toEqual({ ok: false, reason: "not_json" });
    expect(parseAgentJson('{"veto": true}', reviewerOutputSchema)).toEqual({ ok: false, reason: "schema" });
  });

  it("is quick on text with very many braces", () => {
    const started = Date.now();
    expect(parseAgentJson("{".repeat(200_000), reviewerOutputSchema)).toEqual({ ok: false, reason: "not_json" });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("wrong types are a schema failure, never coerced", () => {
    for (const bad of [{ veto: "false" }, { veto: 0 }, { attempt: "2" }, { attempt: 1.5 }, { attempt: -1 }, { capturesReportedBug: null }]) {
      expect(parseAgentJson(JSON.stringify({ ...review, ...bad }), reviewerOutputSchema)).toEqual({ ok: false, reason: "schema" });
    }
  });

  it("refuses over-long fields instead of cutting them", () => {
    expect(parseAgentJson(JSON.stringify({ ...review, reason: "x".repeat(600) }), reviewerOutputSchema).ok).toBe(true);
    expect(parseAgentJson(JSON.stringify({ ...review, reason: "x".repeat(601) }), reviewerOutputSchema)).toEqual({ ok: false, reason: "schema" });
    expect(parseAgentJson(JSON.stringify({ ...triage, notes: { "gh-3": "x".repeat(201) } }), triageOutputSchema)).toEqual({ ok: false, reason: "schema" });
    expect(parseAgentJson(JSON.stringify({ summary: "x".repeat(1201), questions: [] }), reporterOutputSchema)).toEqual({ ok: false, reason: "schema" });
    expect(parseAgentJson(JSON.stringify({ summary: "ok", questions: [{ key: "gh-1", body: "x".repeat(1501) }] }), reporterOutputSchema)).toEqual({ ok: false, reason: "schema" });
  });

  it("triage: keys must be bug keys and groups need two", () => {
    expect(parseAgentJson(JSON.stringify(triage), triageOutputSchema).ok).toBe(true);
    expect(parseAgentJson(JSON.stringify({ ...triage, duplicates: [["gh-3"]] }), triageOutputSchema).ok).toBe(false);
    expect(parseAgentJson(JSON.stringify({ ...triage, severity: { "../x": "high" } }), triageOutputSchema).ok).toBe(false);
    const proto = parseAgentJson('{"duplicates":[],"severity":{"__proto__":"high"}}', triageOutputSchema);
    if (proto.ok) {
      expect(Object.hasOwn(proto.value.severity, "__proto__")).toBe(false);
      expect(Object.getPrototypeOf(proto.value.severity)).toBe(Object.prototype);
    }
    expect(({} as Record<string, unknown>)["high"]).toBeUndefined();
    expect(parseAgentJson(JSON.stringify({ ...triage, severity: { "gh-3": "urgent" } }), triageOutputSchema).ok).toBe(false);
  });

  it("keeps only the fields the schema names", () => {
    const parsed = parseAgentJson(JSON.stringify({ ...review, extra: "x" }), reviewerOutputSchema);
    expect(parsed).toEqual({ ok: true, value: review });
  });
});

describe("parseStrictAgentJson", () => {
  const text = JSON.stringify(review);

  it("reads exactly one object, with white space or one code fence around it", () => {
    for (const wrapped of [text, `  \n${text}\n `, `\`\`\`json\n${text}\n\`\`\``, `\`\`\`\n${text}\n\`\`\`\n`, `\`\`\`JSON \r\n${text}\r\n\`\`\``]) {
      expect(parseStrictAgentJson(wrapped, reviewerOutputSchema)).toEqual({ ok: true, value: review });
    }
  });

  const bad: [string, string, string][] = [
    ["prose before", `ok ${text}`, "extra_text"],
    ["prose after", `${text} ok`, "extra_text"],
    ["two objects", `${text}${text}`, "extra_text"],
    ["two objects apart", `${text}\n${text}`, "extra_text"],
    ["a fence with prose before", `ok\n\`\`\`\n${text}\n\`\`\``, "extra_text"],
    ["no object", "nothing", "missing"],
    ["empty", "", "missing"],
    ["broken", '{"attempt": 1,', "not_json"],
    ["an array", `[${text}]`, "extra_text"],
    ["duplicate key", '{"veto":true,"veto":false}', "duplicate_key"],
    ["duplicate key with an escape", '{"veto":true,"v\\u0065to":false}', "duplicate_key"],
    ["duplicate key after nested objects and strings with braces", '{"a":{"b":1},"c":"}, \\"a\\":","d":[{"a":1}],"a":2}', "duplicate_key"],
    ["wrong shape", '{"veto":true}', "schema"],
  ];
  it.each(bad)("%s fails", (_name, input, reason) => {
    expect(parseStrictAgentJson(input, reviewerOutputSchema)).toEqual({ ok: false, reason });
  });

  it("keys of nested objects and keys that only look like keys inside strings are not duplicates", () => {
    const nested = '{"attempt":2,"veto":false,"capturesReportedBug":true,"specialCasesTest":false,"reason":"a, \\"veto\\": true","x":{"veto":1,"veto":2}}';
    expect(parseStrictAgentJson(nested, reviewerOutputSchema).ok).toBe(true);
  });

  it("the lenient reading stays lenient for triage and reporter", () => {
    expect(parseAgentJson(`ok ${JSON.stringify(triage)} bye`, triageOutputSchema).ok).toBe(true);
  });
});

describe("unusable marker", () => {
  it.each(UNUSABLE_REASONS)("round-trips %s", (reason) => {
    expect(readUnusableMarker(unusableMarker(reason))).toBe(reason);
  });

  it("is read only when it is the whole text, and an unknown reason counts as invalid", () => {
    expect(readUnusableMarker('sure: {"pbmUnusable":"capped"}')).toBeUndefined();
    expect(readUnusableMarker(`  ${unusableMarker("capped")}\n`)).toBe("capped");
    expect(readUnusableMarker('{"pbmUnusable":"fine"}')).toBe("invalid");
    expect(readUnusableMarker('{"pbmUnusable":null}')).toBe("invalid");
  });

  it("is not found in ordinary text", () => {
    expect(readUnusableMarker(JSON.stringify(review))).toBeUndefined();
    expect(readUnusableMarker("nothing")).toBeUndefined();
  });
});
