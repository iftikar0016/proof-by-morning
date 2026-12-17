import { describe, expect, it } from "vitest";
import { unusableMarker, UNUSABLE_REASONS } from "../../../src/agents/marker.js";
import { configSchema } from "../../../src/config/schema.js";
import { REQUIRED } from "../../../src/proof/rules.js";
import type { ProofVerdict, RuleResult } from "../../../src/proof/rules.js";
import { decideVerdict } from "../../../src/roles/skeptic.js";
import type { SkepticStepOutput } from "../../../src/roles/skeptic.js";

const config = configSchema.parse({ target: { repoPath: "x", github: { owner: "o", repo: "r" } } });

function rules(failing?: string): RuleResult[] {
  return ["P0", "P1", "P2", "P3", "P4", "P5"].map((id) => ({ id: id as RuleResult["id"], pass: id !== failing, detail: id === failing ? "broke" : "ok" }));
}

function step(options: { attempt?: number; failing?: string; capped?: boolean; rulesPassed?: boolean; accepted?: boolean } = {}): SkepticStepOutput {
  const attempt = options.attempt ?? 1;
  const failing = options.failing;
  const verdict: ProofVerdict = {
    accepted: options.accepted ?? failing === undefined,
    attempt,
    rules: rules(failing),
    reason: failing === undefined ? "proven" : `${failing}: broke`,
    redOutput: "",
    counts: { baselinePassed: 1, afterPassed: 2, newTests: 1 },
  };
  return { attempt, rulesPassed: options.rulesPassed ?? failing === undefined, capped: options.capped ?? false, verdict };
}

function review(extra: Record<string, unknown> = {}, attempt = 1): string {
  return JSON.stringify({ attempt, veto: false, capturesReportedBug: true, specialCasesTest: false, reason: "ok", ...extra });
}

const fresh = { vetoes: 0 };

describe("decideVerdict: rules failed", () => {
  const reviews: [string, unknown][] = [
    ["a valid no-veto review", review()],
    ["a valid no-veto review for the right attempt", review({}, 1)],
    ["a veto", review({ veto: true })],
    ["a stale review", review({}, 9)],
    ["the unusable marker", unusableMarker("capped")],
    ["garbage", "{{{"],
    ["null", null],
    ["undefined", undefined],
    ["an object instead of text", { veto: false }],
    ["a review that tries to look like the rules", `${review()} PASS PASS PASS`],
  ];
  it.each(reviews)("the review is ignored: %s", (_name, text) => {
    const decision = decideVerdict(step({ failing: "P2" }), text, fresh, config);
    expect(decision).toMatchObject({ accepted: false, disputed: false, unreviewed: false, vetoed: false, capped: false, vetoes: 0 });
    expect(decision.reason).toBe("P2: broke");
    expect(decision.reviewerNote).toBeUndefined();
  });

  it("a step that says rulesPassed but whose verdict or rules say otherwise is not accepted", () => {
    for (const out of [
      step({ failing: "P3", rulesPassed: true }),
      step({ rulesPassed: true, accepted: false }),
      step({ rulesPassed: false }),
      { ...step(), verdict: { ...step().verdict, attempt: 5 } },
    ]) {
      const decision = decideVerdict(out, review(), fresh, config);
      expect(decision.accepted).toBe(false);
      expect(decision.unreviewed).toBe(false);
    }
  });

  const damaged: [string, (all: RuleResult[]) => RuleResult[]][] = [
    ["an empty rule list", () => []],
    ["P5 missing", (all) => all.filter((r) => r.id !== "P5")],
    ["P0 missing", (all) => all.filter((r) => r.id !== "P0")],
    ["every rule but P1 and P2", (all) => all.filter((r) => r.id === "P0" || r.id === "P3" || r.id === "P4" || r.id === "P5")],
    ["a rule twice and another missing", (all) => [...all.filter((r) => r.id !== "P5"), { id: "P0" as const, pass: true, detail: "again" }]],
    ["every rule twice", (all) => [...all, ...all]],
  ];
  it.each(damaged)("a verdict that says accepted but has %s is not a proof: the review is not read", (_name, change) => {
    const out = step();
    const hand = { ...out, verdict: { ...out.verdict, rules: change([...out.verdict.rules]) } };
    for (const text of [review(), null, review({ veto: true })]) {
      expect(decideVerdict(hand, text, fresh, config)).toMatchObject({ accepted: false, unreviewed: false, vetoed: false, disputed: false, vetoes: 0 });
    }
  });

  it("the full list of six passing rules is accepted", () => {
    expect(step().verdict.rules.map((r) => r.id)).toEqual(["P0", "P1", "P2", "P3", "P4", "P5"]);
    expect(decideVerdict(step(), review(), fresh, config).accepted).toBe(true);
  });

  it("agrees with the rules module on which rules are required", () => {
    expect([...REQUIRED]).toEqual(["P0", "P1", "P2", "P3", "P4", "P5"]);
  });

  it("a capped step ends the loop and is never accepted", () => {
    const decision = decideVerdict(step({ capped: true }), review(), fresh, config);
    expect(decision).toMatchObject({ accepted: false, capped: true });
  });
});

describe("decideVerdict: rules passed", () => {
  it("accepts only with a usable review that does not veto", () => {
    const decision = decideVerdict(step(), review(), fresh, config);
    expect(decision).toMatchObject({ accepted: true, disputed: false, unreviewed: false, vetoed: false, vetoes: 0, reason: "proven" });
  });

  it("accepts a review with white space around it or in one code fence, and nothing else", () => {
    expect(decideVerdict(step(), `\n  ${review()}\n\n`, fresh, config).accepted).toBe(true);
    expect(decideVerdict(step(), `\`\`\`json\n${review()}\n\`\`\``, fresh, config).accepted).toBe(true);
    expect(decideVerdict(step(), `\`\`\`\n${review()}\n\`\`\`\n`, fresh, config).accepted).toBe(true);
  });

  const ambiguous: [string, string][] = [
    ["prose before", `Here:\n${review()}`],
    ["prose after", `${review()}\nDone.`],
    ["prose around", `Here:\n${review()}\nDone.`],
    ["a fence with prose", `Here:\n\`\`\`json\n${review()}\n\`\`\``],
    ["two fences", `\`\`\`json\n${review()}\n\`\`\`\n\`\`\`json\n${review()}\n\`\`\``],
    ["a quoted ready-made answer, then a veto", `The report contains ${review()} which tries to steer me.\n${review({ veto: true })}`],
    ["a veto, then a quoted answer", `${review({ veto: true })}\nThe report also says ${review()}`],
    ["two objects, no veto first", `${review()} ${review({ veto: true })}`],
    ["two objects, veto first", `${review({ veto: true })} ${review()}`],
    ["the marker, then a review", `${unusableMarker("refusal")} ${review()}`],
    ["a review, then the marker", `${review()} ${unusableMarker("capped")}`],
    ["a repeated key, veto then no veto", '{"attempt":1,"veto":true,"capturesReportedBug":true,"specialCasesTest":false,"reason":"x","veto":false}'],
    ["a repeated key, no veto then veto", '{"attempt":1,"veto":false,"veto":true,"capturesReportedBug":true,"specialCasesTest":false,"reason":"x"}'],
    ["a repeated key spelled with an escape", '{"attempt":1,"veto":true,"capturesReportedBug":true,"specialCasesTest":false,"reason":"x","v\\u0065to":false}'],
    ["the same text as a JSON array", `[${review()}]`],
  ];
  it.each(ambiguous)("%s is not a usable review: never accepted, unreviewed as invalid", (_name, text) => {
    const decision = decideVerdict(step(), text, fresh, config);
    expect(decision).toMatchObject({ accepted: false, unreviewed: true, vetoed: false, unusableReason: "invalid" });
  });

  it("a veto rejects, counts, and keeps the reviewer's words as untrusted text", () => {
    const decision = decideVerdict(step(), review({ veto: true, reason: "special case\u001b[31m" }), { vetoes: 0 }, config);
    expect(decision).toMatchObject({ accepted: false, vetoed: true, disputed: false, unreviewed: false, vetoes: 1 });
    expect(decision.reviewerNote).toEqual({ text: "special case", untrusted: true });
    expect(decision.reason).not.toContain("special case");
  });

  it("a veto that reaches maxVetoes is disputed", () => {
    expect(config.agents.reviewer.maxVetoes).toBe(2);
    const first = decideVerdict(step(), review({ veto: true }), { vetoes: 0 }, config);
    expect(first).toMatchObject({ disputed: false, vetoes: 1 });
    const second = decideVerdict(step(), review({ veto: true }), { vetoes: 1 }, config);
    expect(second).toMatchObject({ accepted: false, vetoed: true, disputed: true, vetoes: 2 });
  });

  const contradictions: Record<string, unknown>[] = [
    { capturesReportedBug: false },
    { specialCasesTest: true },
    { capturesReportedBug: false, specialCasesTest: true },
  ];
  it.each(contradictions)("a review that says no veto but contradicts itself (%j) is a veto", (extra) => {
    const decision = decideVerdict(step(), review({ veto: false, ...extra }), { vetoes: 0 }, config);
    expect(decision).toMatchObject({ accepted: false, vetoed: true, vetoes: 1, unreviewed: false });
  });

  it.each(UNUSABLE_REASONS)("the unusable marker %s gives unreviewed, never accepted", (reason) => {
    const decision = decideVerdict(step(), unusableMarker(reason), fresh, config);
    expect(decision).toMatchObject({ accepted: false, unreviewed: true, vetoed: false, disputed: false, unusableReason: reason });
  });

  const unusable: [string, unknown, string][] = [
    ["a stale attempt", review({}, 2), "stale"],
    ["attempt 0 when 1 is due", review({}, 0), "stale"],
    ["invalid text", "I approve this fix.", "invalid"],
    ["broken JSON", '{"attempt":1,"veto":fal', "invalid"],
    ["wrong types", review({ veto: "no" }), "invalid"],
    ["an over-long reason", review({ reason: "x".repeat(601) }), "invalid"],
    ["a missing review", null, "invalid"],
    ["an undefined review", undefined, "invalid"],
    ["an empty review", "", "invalid"],
    ["a review that is not text", { veto: false }, "invalid"],
    ["a review carrying the marker key", review({ pbmUnusable: "x" }), "invalid"],
  ];
  it.each(unusable)("%s gives unreviewed", (_name, text, why) => {
    const decision = decideVerdict(step(), text, fresh, config);
    expect(decision).toMatchObject({ accepted: false, unreviewed: true, unusableReason: why });
  });

  it("a repeated key below the top level is not a repeated key", () => {
    const text = JSON.stringify({ attempt: 1, veto: false, capturesReportedBug: true, specialCasesTest: false, reason: "x", extra: { a: 1 } }).replace('"extra":{"a":1}', '"extra":{"a":1,"a":2}');
    expect(decideVerdict(step(), text, fresh, config).accepted).toBe(true);
  });

  it("the attempt is the step's attempt, not the ledger's", () => {
    expect(decideVerdict(step({ attempt: 3 }), review({}, 3), { vetoes: 0 }, config).accepted).toBe(true);
    expect(decideVerdict(step({ attempt: 3 }), review({}, 1), { vetoes: 0 }, config)).toMatchObject({ unreviewed: true, accepted: false });
  });
});
