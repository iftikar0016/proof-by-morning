import { z } from "zod";

// Shapes from docs/SPEC.md section 8. Every object is strict: an unknown key is an error.

const positiveInt = z.number().int().positive();
const positiveNumber = z.number().positive();
const nonEmptyString = z.string().min(1);
const strings = z.array(nonEmptyString);

const deadline = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "must be a local time written HH:MM (00:00 to 23:59)");

const sonarSeverity = z.enum(["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"]);
const effort = z.enum(["low", "medium", "high", "xhigh", "max"]);

const target = z.strictObject({
  repoPath: nonEmptyString,
  github: z.strictObject({ owner: nonEmptyString, repo: nonEmptyString }),
  baseBranch: nonEmptyString.default("main"),
  testCommand: z.array(nonEmptyString).min(1).default(["npx", "vitest", "run"]),
  // Any file named *.test.* or *.spec.* anywhere: some projects (cheerio) keep specs beside the source.
  testGlobs: strings.default(["**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"]),
  // SPEC 7.2. The proof also protects a fixed list of its own (src/proof/tamper.ts), whatever is written here.
  protectedGlobs: strings.default([
    "package.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "vitest.config.*",
    "vite.config.*",
    "tsconfig*.json",
    ".github/**",
    ".husky/**",
    ".npmrc",
    ".pbm/**",
    "pbm.config.json",
    "sonar-project.properties",
  ]),
});

const githubSource = z.strictObject({
  enabled: z.boolean().default(true),
  labels: strings.default(["bug"]),
  max: positiveInt.default(50),
});

const sonarSource = z
  .strictObject({
    enabled: z.boolean().default(true),
    /** False: SonarQube is a check only (rule P5 on the scratch project); no issues are read from `projectKey`. */
    readIssues: z.boolean().default(true),
    organization: nonEmptyString.optional(),
    projectKey: nonEmptyString.optional(),
    types: z.array(z.enum(["BUG", "VULNERABILITY", "CODE_SMELL"])).default(["BUG"]),
    severities: z.array(sonarSeverity).default(["BLOCKER", "CRITICAL", "MAJOR"]),
    max: positiveInt.default(50),
  })
  .superRefine((value, ctx) => {
    if (!value.enabled) {
      return;
    }
    for (const field of ["organization", "projectKey"] as const) {
      if (value[field] === undefined) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `required when sources.sonar is enabled`,
        });
      }
    }
  });

const sources = z.strictObject({
  github: githubSource.prefault({}),
  sonar: sonarSource.prefault({ enabled: false }),
});

const triage = z.strictObject({
  labelWeights: z.record(z.string(), z.number()).default({ "priority:high": 30, "priority:low": -10 }),
  penaltyLabels: strings.default(["needs-info", "wontfix"]),
});

const night = z.strictObject({
  maxBugs: z.number().int().min(1).max(50).default(12),
  maxFixAttempts: z.number().int().min(1).max(10).default(3),
  maxDraftPrs: z.number().int().min(1).max(5).default(5),
  deadline: deadline.default("06:30"),
  maxHours: positiveInt.default(8),
  maxMinutesPerBug: positiveInt.default(45),
  watch: z.boolean().default(false),
  /** One more try, while on watch, at the bugs the first pass could not finish (SPEC 5.1). Only with `watch: true`. */
  secondPass: z.boolean().default(true),
  watchMinutes: positiveInt.default(20),
});

/** Letters, digits, `.`, `_` and `-`, starting with a letter or digit: safe to write into a settings file as it is. One linear scan. */
export function isPlainWord(text: string): boolean {
  if (text.length === 0 || text.length > 64) {
    return false;
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const alnum = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (!alnum && (i === 0 || (code !== 46 && code !== 95 && code !== 45))) {
      return false;
    }
  }
  return true;
}

/** Letters, digits, `_`, `-` and `*`: a tool name pattern for `--deny-tool`. One linear scan. */
export function isToolPattern(text: string): boolean {
  if (text.length === 0 || text.length > 64) {
    return false;
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const ok = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45 || code === 42;
    if (!ok) {
      return false;
    }
  }
  return true;
}

const toolPattern = z.string().refine(isToolPattern, "must be a tool name pattern: letters, digits, '_', '-' or '*', up to 64 characters");

const plainWord = z.string().refine(isPlainWord, "must be a plain word: letters, digits, '.', '_' or '-', up to 64 characters");

const tirion = z.strictObject({
  command: nonEmptyString.default("tirion"),
  /** The model and effort `pbm setup` writes into Tirion's settings. */
  model: plainWord.default("claude-haiku-5-5"),
  effort: plainWord.default("high"),
  timeoutMinutes: positiveInt.default(15),
  maxCallsPerNight: positiveInt.default(60),
  maxCallsPerBug: positiveInt.default(6),
  /** Tools Tirion may never use (each is passed as `--deny-tool`): under `fail-on-ask` an ask for one ends the run. */
  denyTools: z.array(toolPattern).default(["web*"]),
  maxModelRequestsPerTurn: positiveInt.default(80),
  maxUsdPerCall: positiveNumber.default(2),
  home: nonEmptyString.default(".pbm/tirion-home"),
});

/** The one model whose price is known here (dollars per million tokens). Any other model needs `agents.pricing`. */
export const DEFAULT_AGENT_MODEL = "claude-haiku-5-5";
export const DEFAULT_AGENT_PRICING = { inputUsdPerMTok: 0.1, outputUsdPerMTok: 0.5 } as const;

const agentsObject = z.strictObject({
  model: nonEmptyString.default(DEFAULT_AGENT_MODEL),
  timeoutSeconds: positiveInt.default(300),
  maxTokens: positiveInt.default(16000),
  effort: z
    .strictObject({
      triage: effort.default("low"),
      reviewer: effort.default("medium"),
      reporter: effort.default("low"),
    })
    .prefault({}),
  contextManagement: z.boolean().default(false),
  maxCallsPerNight: positiveInt.default(80),
  pricing: z
    .strictObject({
      inputUsdPerMTok: positiveNumber.optional(),
      outputUsdPerMTok: positiveNumber.optional(),
    })
    .prefault({}),
  reviewer: z
    .strictObject({ maxVetoes: z.number().int().min(1).max(5).default(2) })
    .prefault({}),
});

// A price that is not known is refused rather than guessed: the spend cap counts with it.
const agents = agentsObject
  .superRefine((value, ctx) => {
    if (value.model === DEFAULT_AGENT_MODEL) {
      return;
    }
    for (const field of ["inputUsdPerMTok", "outputUsdPerMTok"] as const) {
      if (value.pricing[field] === undefined) {
        ctx.addIssue({ code: "custom", path: ["pricing", field], message: `required: agents.model ${JSON.stringify(value.model)} has no price known here` });
      }
    }
  })
  .transform((value) => ({
    ...value,
    pricing: {
      inputUsdPerMTok: value.pricing.inputUsdPerMTok ?? DEFAULT_AGENT_PRICING.inputUsdPerMTok,
      outputUsdPerMTok: value.pricing.outputUsdPerMTok ?? DEFAULT_AGENT_PRICING.outputUsdPerMTok,
    },
  }));

const spend = z.strictObject({ maxUsdPerNight: positiveNumber.default(15) });

const outage = z.strictObject({
  budgetMinutes: positiveInt.default(20),
  pauseMinutes: positiveInt.default(5),
});

const sandbox = z.strictObject({
  tests: z.enum(["docker", "local"]).default("docker"),
  image: nonEmptyString.default("node:22-bookworm-slim"),
  memory: nonEmptyString.default("2g"),
  cpus: positiveNumber.default(2),
  testTimeoutMinutes: positiveInt.default(10),
});

const publish = z.strictObject({
  mode: z.enum(["draft-pr", "dry-run"]).default("draft-pr"),
  label: nonEmptyString.default("proof-by-morning"),
  /** A night on someone else's project: the branch and the draft PRs go to this fork; issues are still read from `target.github`. */
  github: z.strictObject({ owner: nonEmptyString, repo: nonEmptyString }).optional(),
});

const paths = z.strictObject({
  state: nonEmptyString.default(".pbm"),
  runs: nonEmptyString.default("runs"),
});

export const configSchema = z.strictObject({
  target,
  sources: sources.prefault({}),
  triage: triage.prefault({}),
  night: night.prefault({}),
  tirion: tirion.prefault({}),
  agents: agents.prefault({}),
  spend: spend.prefault({}),
  outage: outage.prefault({}),
  sandbox: sandbox.prefault({}),
  publish: publish.prefault({}),
  paths: paths.prefault({}),
}).superRefine((value, ctx) => {
  if (value.sources.sonar.enabled && !value.sources.sonar.readIssues && !value.sources.github.enabled) {
    ctx.addIssue({
      code: "custom",
      path: ["sources"],
      message: "no source of bugs: sources.github.enabled is false and sources.sonar.readIssues is false",
    });
  }
});

export type PbmConfig = z.infer<typeof configSchema>;
