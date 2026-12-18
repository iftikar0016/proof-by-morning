import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../../../src/config/load.js";
import { useTempDirs } from "../../helpers/tmp.js";

const tempDir = useTempDirs();
const examplePath = fileURLToPath(new URL("../../../pbm.config.example.json", import.meta.url));
const exampleText = readFileSync(examplePath, "utf8");

type Json = { [key: string]: unknown };
const REMOVE = Symbol("remove");
/** Set (or remove) the value at a dotted path, creating objects on the way. */
type Edit = readonly [path: string, value: unknown];

function applyEdits(root: Json, edits: readonly Edit[]): void {
  for (const [path, value] of edits) {
    const parts = path.split(".");
    const last = parts.pop() as string;
    let node = root;
    for (const part of parts) {
      node = (node[part] ??= {}) as Json;
    }
    if (value === REMOVE) {
      delete node[last];
    } else {
      node[last] = value;
    }
  }
}

/** Write the example with `edits` applied and load it. */
function load(edits: readonly Edit[] = [], dir = tempDir()): ReturnType<typeof loadConfig> {
  const config = JSON.parse(exampleText) as Json;
  applyEdits(config, edits);
  const file = join(dir, "pbm.config.json");
  writeFileSync(file, JSON.stringify(config));
  return loadConfig(file);
}

function problems(edits: readonly Edit[]): { path: string; message: string }[] {
  try {
    load(edits);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return [...(error as ConfigError).problems];
  }
  throw new Error("expected the config to be rejected");
}

describe("the model of the agents and its price", () => {
  it.each([
    [[["agents.model", "claude-sonnet-5-5"], ["agents.pricing", {}]], "agents.pricing.inputUsdPerMTok"],
    [[["agents.model", "claude-sonnet-5-5"], ["agents.pricing", { inputUsdPerMTok: 3 }]], "agents.pricing.outputUsdPerMTok"],
  ] as const)("refuses another model without a price (%#)", (edits, path) => {
    const found = problems(edits);
    expect(found.map((p) => p.path)).toContain(path);
    expect(found.some((p) => p.message.includes("no price known"))).toBe(true);
  });

  it("accepts another model with both prices", () => {
    const { config } = load([["agents.model", "claude-sonnet-5-5"], ["agents.pricing", { inputUsdPerMTok: 3, outputUsdPerMTok: 15 }]]);
    expect(config.agents.model).toBe("claude-sonnet-5-5");
    expect(config.agents.pricing).toEqual({ inputUsdPerMTok: 3, outputUsdPerMTok: 15 });
  });

  it("knows the price of the default model, so a config may leave it out", () => {
    const { config } = load([["agents.pricing", REMOVE], ["agents.model", REMOVE]]);
    expect(config.agents.model).toBe("claude-haiku-5-5");
    expect(config.agents.pricing).toEqual({ inputUsdPerMTok: 0.1, outputUsdPerMTok: 0.5 });
    expect(config.agents.maxTokens).toBe(16000);
  });
});

describe("loadConfig", () => {
  it("accepts the example, which spells out every key", () => {
    const { config, hash } = loadConfig(examplePath);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(config.night.maxFixAttempts).toBe(3);
    expect(config.agents.reviewer.maxVetoes).toBe(2);
    expect(config.target.testCommand).toEqual(["npx", "vitest", "run"]);
  });

  it("resolves paths relative to the config file's directory", () => {
    const dir = tempDir();
    const { config } = load([], dir);
    expect(config.target.repoPath).toBe(resolve(dir, "test/fixtures/target-ts"));
    expect(config.tirion.home).toBe(resolve(dir, ".pbm/tirion-home"));
    expect(config.paths).toEqual({ state: resolve(dir, ".pbm"), runs: resolve(dir, "runs") });
    expect(dirname(loadConfig(examplePath).config.paths.state)).toBe(dirname(examplePath));
  });

  it("applies the defaults from SPEC 8 to a minimal file", () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "min.json"),
      JSON.stringify({ target: { repoPath: "../demo", github: { owner: "o", repo: "r" } } }),
    );
    const { config } = loadConfig(join(dir, "min.json"));
    expect(config.night).toEqual({ maxBugs: 12, maxFixAttempts: 3, maxDraftPrs: 5, deadline: "06:30", maxHours: 8, maxMinutesPerBug: 45, watch: false, secondPass: true, watchMinutes: 20 });
    expect(config.tirion.denyTools).toEqual(["web*"]);
    expect(config.tirion).toMatchObject({ command: "tirion", timeoutMinutes: 15, maxCallsPerNight: 60, maxCallsPerBug: 6, maxModelRequestsPerTurn: 80, maxUsdPerCall: 2 });
    expect(config.agents).toMatchObject({ model: "claude-haiku-5-5", timeoutSeconds: 300, maxTokens: 16000, maxCallsPerNight: 80, contextManagement: false });
    expect(config.agents.effort).toEqual({ triage: "low", reviewer: "medium", reporter: "low" });
    expect(config.agents.pricing).toEqual({ inputUsdPerMTok: 0.1, outputUsdPerMTok: 0.5 });
    expect(config.spend.maxUsdPerNight).toBe(15);
    expect(config.outage).toEqual({ budgetMinutes: 20, pauseMinutes: 5 });
    expect(config.sandbox).toMatchObject({ tests: "docker", image: "node:22-bookworm-slim", memory: "2g", cpus: 2, testTimeoutMinutes: 10 });
    expect(config.publish).toEqual({ mode: "draft-pr", label: "proof-by-morning" });
    expect(config.sources.github).toEqual({ enabled: true, labels: ["bug"], max: 50 });
    expect(config.sources.sonar.enabled).toBe(false);
    expect(config.target.baseBranch).toBe("main");
    // No folder or suffix is assumed: specs beside the source (cheerio's src/**/*.spec.ts) count as tests.
    expect(config.target.testGlobs).toEqual(["**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"]);
    expect(config.target.protectedGlobs).toEqual(expect.arrayContaining(["package.json", "vitest.config.*", "vite.config.*", ".husky/**", ".npmrc", ".pbm/**", "pbm.config.json", "sonar-project.properties"]));
  });

  describe("limits name the offending field", () => {
    const cases: (readonly Edit[])[] = [
      [["night.maxFixAttempts", 0]],
      [["night.maxFixAttempts", 11]],
      [["night.maxFixAttempts", 2.5]],
      [["night.maxDraftPrs", 6]],
      [["night.maxDraftPrs", 0]],
      [["night.maxBugs", 51]],
      [["night.maxBugs", 0]],
      [["agents.reviewer.maxVetoes", 6]],
      [["agents.reviewer.maxVetoes", 0]],
      [["night.deadline", "6:30"]],
      [["night.deadline", "24:00"]],
      [["night.deadline", "06:60"]],
      [["night.deadline", 630]],
      [["night.maxHours", 0]],
      [["night.maxMinutesPerBug", -5]],
      [["tirion.timeoutMinutes", 1.5]],
      [["tirion.maxCallsPerNight", 0]],
      [["tirion.maxCallsPerBug", 0]],
      [["tirion.denyTools", ["web search"]]],
      [["tirion.denyTools", ["a;b"]]],
      [["tirion.denyTools", [""]]],
      [["night.secondPass", "yes"]],
      [["tirion.maxModelRequestsPerTurn", 0]],
      [["tirion.maxUsdPerCall", 0]],
      [["spend.maxUsdPerNight", -1]],
      [["agents.pricing.inputUsdPerMTok", 0]],
      [["agents.pricing.outputUsdPerMTok", -20]],
      [["agents.maxCallsPerNight", 0]],
      [["agents.timeoutSeconds", 0]],
      [["outage.budgetMinutes", 0]],
      [["outage.pauseMinutes", 0]],
      [["sandbox.testTimeoutMinutes", 0]],
      [["publish.mode", "push"]],
      [["agents.effort.reviewer", "extreme"]],
      [["target.testCommand", []]],
      [["target.repoPath", REMOVE]],
      [["target.github.owner", REMOVE]],
    ];
    it.each(cases)("%j", (edit) => {
      // A bad entry of a list is reported at the entry (`tirion.denyTools.0`).
      expect(problems([edit]).some((p) => p.path === edit[0] || p.path.startsWith(`${edit[0]}.`))).toBe(true);
    });
  });

  it("lists every problem at once, with its JSON path in the message", () => {
    let message = "";
    try {
      load([
        ["night.maxFixAttempts", 99],
        ["night.deadline", "late"],
        ["sources.github.labels", [1]],
      ]);
    } catch (error) {
      message = (error as ConfigError).message;
    }
    expect(message).toContain("night.maxFixAttempts:");
    expect(message).toContain("night.deadline:");
    expect(message).toContain("sources.github.labels.0:");
  });

  it("rejects an unknown key anywhere, naming it", () => {
    expect(problems([["extra", 1]])).toEqual([{ path: "extra", message: "unknown key" }]);
    expect(problems([["night.maxFixAttemps", 2]])).toEqual([
      { path: "night.maxFixAttemps", message: "unknown key" },
    ]);
    expect(problems([["agents.reviewer.typo", 1]]).map((p) => p.path)).toEqual([
      "agents.reviewer.typo",
    ]);
  });

  it("requires organization and projectKey when the Sonar source is enabled", () => {
    const found = problems([["sources.sonar", { enabled: true }]]);
    expect(found.map((p) => p.path).sort()).toEqual([
      "sources.sonar.organization",
      "sources.sonar.projectKey",
    ]);
  });

  it("reads SonarQube issues by default and accepts readIssues: false as a check only", () => {
    const sonar = { enabled: true, organization: "o", projectKey: "p" };
    expect(load([["sources.sonar", sonar]]).config.sources.sonar.readIssues).toBe(true);
    expect(load([["sources.sonar", { ...sonar, readIssues: false }]]).config.sources.sonar.readIssues).toBe(false);
  });

  it("refuses readIssues: false with GitHub off, but not a Sonar source that is off", () => {
    const sonar = { enabled: true, organization: "o", projectKey: "p", readIssues: false };
    const found = problems([
      ["sources.github.enabled", false],
      ["sources.sonar", sonar],
    ]);
    expect(found.map((p) => p.path)).toEqual(["sources"]);
    expect(found[0]?.message).toContain("no source of bugs");
    expect(() => load([["sources.github.enabled", false], ["sources.sonar", { ...sonar, enabled: false }]])).not.toThrow();
  });

  it("reports a missing file, bad JSON and a non-object file as config errors", () => {
    const dir = tempDir();
    expect(() => loadConfig(join(dir, "missing.json"))).toThrow(/cannot read file/);
    writeFileSync(join(dir, "bad.json"), "{ nope");
    expect(() => loadConfig(join(dir, "bad.json"))).toThrow(/not valid JSON/);
    writeFileSync(join(dir, "arr.json"), "[]");
    expect(() => loadConfig(join(dir, "arr.json"))).toThrow(ConfigError);
  });

  describe("hash", () => {
    it("ignores key order and whitespace", () => {
      const dir = tempDir();
      const reverse = (value: unknown): unknown =>
        value !== null && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(
              Object.entries(value)
                .reverse()
                .map(([k, v]) => [k, reverse(v)]),
            )
          : value;
      const reordered = JSON.stringify(reverse(JSON.parse(exampleText)), null, "\t");
      writeFileSync(join(dir, "pbm.config.json"), reordered);
      expect(reordered).not.toBe(exampleText);
      expect(loadConfig(join(dir, "pbm.config.json")).hash).toBe(loadConfig(examplePath).hash);
    });

    it("changes when one value changes", () => {
      const base = load().hash;
      expect(load([["night.maxBugs", 11]]).hash).not.toBe(base);
      expect(load([["target.testCommand", ["npm", "test"]]]).hash).not.toBe(base);
    });

    it("counts defaults as values, and does not depend on the directory", () => {
      const a = load([["night.maxHours", REMOVE]], tempDir()).hash;
      const b = load([], tempDir()).hash;
      expect(a).toBe(b);
    });
  });
});
