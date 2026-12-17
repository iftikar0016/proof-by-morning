import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { z } from "zod";
import { hashCanonical } from "../state/hash.js";
import { configSchema } from "./schema.js";
import type { PbmConfig } from "./schema.js";

export interface ConfigProblem {
  /** Dotted JSON path, for example `night.maxFixAttempts`. Empty for the file as a whole. */
  readonly path: string;
  readonly message: string;
}

export class ConfigError extends Error {
  readonly file: string;
  readonly problems: readonly ConfigProblem[];

  constructor(file: string, problems: readonly ConfigProblem[]) {
    super(
      `invalid config ${file}:\n${problems
        .map((p) => `  ${p.path === "" ? "(file)" : p.path}: ${p.message}`)
        .join("\n")}`,
    );
    this.name = "ConfigError";
    this.file = file;
    this.problems = problems;
  }
}

export interface LoadedConfig {
  /** Validated, defaults applied, paths resolved against the config file's directory. */
  readonly config: PbmConfig;
  /** sha256 of the canonical JSON of the config with defaults applied, before paths are resolved. */
  readonly hash: string;
}

function dotted(path: readonly PropertyKey[]): string {
  return path.map(String).join(".");
}

function problemsOf(error: z.ZodError): ConfigProblem[] {
  const problems: ConfigProblem[] = [];
  for (const issue of error.issues) {
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) {
        problems.push({
          path: dotted([...issue.path, key]),
          message: "unknown key",
        });
      }
    } else {
      problems.push({ path: dotted(issue.path), message: issue.message });
    }
  }
  return problems;
}

/**
 * Read, validate and normalise a config file. Throws `ConfigError` listing every
 * problem with its JSON path. Relative paths in the config (`target.repoPath`,
 * `tirion.home`, `paths.state`, `paths.runs`) are resolved against the file's directory.
 * The hash is taken before that, so moving a checkout does not change it.
 */
export function loadConfig(path: string): LoadedConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigError(path, [
      { path: "", message: `cannot read file: ${(error as Error).message}` },
    ]);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(path, [
      { path: "", message: `not valid JSON: ${(error as Error).message}` },
    ]);
  }
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(path, problemsOf(parsed.error));
  }
  const normalised = parsed.data;
  const hash = hashCanonical(normalised);
  const base = dirname(resolve(path));
  const config: PbmConfig = {
    ...normalised,
    target: { ...normalised.target, repoPath: resolve(base, normalised.target.repoPath) },
    tirion: { ...normalised.tirion, home: resolve(base, normalised.tirion.home) },
    paths: {
      state: resolve(base, normalised.paths.state),
      runs: resolve(base, normalised.paths.runs),
    },
  };
  return { config, hash };
}
