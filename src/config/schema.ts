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
});

const tirion = z.strictObject({
  command: nonEmptyString.default("tirion"),
  timeoutMinutes: positiveInt.default(15),
  maxCallsPerNight: positiveInt.default(60),
  maxCallsPerBug: positiveInt.default(6),
  maxModelRequestsPerTurn: positiveInt.default(80),
  maxUsdPerCall: positiveNumber.default(2),
  home: nonEmptyString.default(".pbm/tirion-home"),
});

const agents = z.strictObject({
  model: nonEmptyString.default("claude-opus-5-5"),
  timeoutSeconds: positiveInt.default(300),
  maxTokens: positiveInt.default(32000),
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
      inputUsdPerMTok: positiveNumber.default(4),
      outputUsdPerMTok: positiveNumber.default(20),
    })
    .prefault({}),
  reviewer: z
    .strictObject({ maxVetoes: z.number().int().min(1).max(5).default(2) })
    .prefault({}),
});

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
});

export type PbmConfig = z.infer<typeof configSchema>;
