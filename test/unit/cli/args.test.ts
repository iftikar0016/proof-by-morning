import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, parseArgs, UsageError } from "../../../src/cli/args.js";

describe("parseArgs", () => {
  it("reads run with its options, in any order, and the defaults", () => {
    expect(parseArgs(["run"])).toEqual({ name: "run", config: DEFAULT_CONFIG, fake: false, newNight: false, allowLocalTests: false });
    expect(parseArgs(["run", "--fake", "--new", "--config", "a b/c.json"])).toEqual({ name: "run", config: "a b/c.json", fake: true, newNight: true, allowLocalTests: false });
    expect(parseArgs(["run", "--config=x.json", "--fake"])).toEqual({ name: "run", config: "x.json", fake: true, newNight: false, allowLocalTests: false });
  });

  it("reads --allow-local-tests for run only, and setup with --force", () => {
    expect(parseArgs(["run", "--allow-local-tests"])).toMatchObject({ name: "run", allowLocalTests: true });
    expect(() => parseArgs(["status", "--allow-local-tests"])).toThrow(UsageError);
    expect(parseArgs(["setup"])).toEqual({ name: "setup", config: DEFAULT_CONFIG, force: false });
    expect(parseArgs(["setup", "--force", "--config=p.json"])).toEqual({ name: "setup", config: "p.json", force: true });
    expect(() => parseArgs(["run", "--force"])).toThrow(UsageError);
    expect(() => parseArgs(["setup", "--fake"])).toThrow(UsageError);
  });

  it("reads triage with --config only", () => {
    expect(parseArgs(["triage"])).toEqual({ name: "triage", config: DEFAULT_CONFIG });
    expect(parseArgs(["triage", "--config=p.json"])).toEqual({ name: "triage", config: "p.json" });
    expect(() => parseArgs(["triage", "--fake"])).toThrow(UsageError);
    expect(() => parseArgs(["triage", "--new"])).toThrow(UsageError);
  });

  it("reads status with --config only", () => {
    expect(parseArgs(["status"])).toEqual({ name: "status", config: DEFAULT_CONFIG });
    expect(parseArgs(["status", "--config", "p.json"])).toEqual({ name: "status", config: "p.json" });
    expect(() => parseArgs(["status", "--fake"])).toThrow(UsageError);
    expect(() => parseArgs(["status", "--new"])).toThrow(UsageError);
  });

  it("refuses what it does not know, with one line", () => {
    for (const argv of [[], ["go"], ["run", "--nope"], ["run", "extra"], ["run", "--config"], ["run", "--config="], ["run", "--config", ""]]) {
      const attempt = (): unknown => parseArgs(argv);
      expect(attempt, argv.join(" ")).toThrow(UsageError);
      try {
        attempt();
      } catch (error) {
        expect((error as Error).message).not.toContain("\n");
        expect((error as Error).message).toContain("usage: pbm run");
      }
    }
  });

  it("cuts a long unknown word in the message", () => {
    expect(() => parseArgs(["x".repeat(500)])).toThrow(/^unknown command "x{40}"; usage/);
  });
});
