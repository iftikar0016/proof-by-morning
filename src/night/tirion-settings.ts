// What `pbm setup` writes for Tirion and what a real run checks against (SPEC 12.2). Nothing here reads `~/.tirion`: the settings
// are made from the config, never copied from another place.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PbmConfig } from "../config/schema.js";
import { isPlainWord } from "../config/schema.js";

export const TIRION_PROVIDER_KEY_VARIABLE = "PBM_TIRION_PROVIDER_KEY";

export function tirionSettingsFile(home: string): string {
  return join(home, "config", "user-settings.toml");
}

export function tirionHomeFolder(home: string): string {
  return join(home, "home");
}

/** The settings file for this config. Throws when the model or the effort is not a plain word: nothing odd goes into the file. */
export function tirionSettingsText(config: Pick<PbmConfig, "tirion">): string {
  const { model, effort } = config.tirion;
  for (const [name, value] of [["tirion.model", model], ["tirion.effort", effort]] as const) {
    if (!isPlainWord(value)) {
      throw new RangeError(`${name} must be a plain word (letters, digits, '.', '_' or '-'): ${JSON.stringify(value.slice(0, 40))}`);
    }
  }
  return [
    "schema_version = 1",
    "",
    "[provider_profiles.anthropic.authentication.primary]",
    'source = "environment"',
    `name = "${TIRION_PROVIDER_KEY_VARIABLE}"`,
    "",
    "[model_profiles.pbm]",
    'provider_profile = "anthropic"',
    `base_model = "${model}"`,
    `reasoning_effort = "${effort}"`,
    "",
    "[model_profiles.pbm-utility]",
    'provider_profile = "anthropic"',
    'base_model = "claude-haiku-5-5"',
    'reasoning_effort = "low"',
    "",
    "[roles]",
    'build = "pbm"',
    'utility = "pbm-utility"',
    "",
    "[subagents]",
    "enabled = false",
    "",
    "[memory]",
    "enabled = false",
    "",
    "[telemetry]",
    "enabled = false",
    "",
    "[permissions.shell_sandbox]",
    "hide_credentials_from_commands = true",
    "load_login_shell_environment = false",
    "",
  ].join("\n");
}

/** What is wrong with the settings file of `tirion.home`, or undefined when it is there and is the one this config makes. */
export function tirionSettingsProblem(config: Pick<PbmConfig, "tirion">): string | undefined {
  const file = tirionSettingsFile(config.tirion.home);
  if (!existsSync(file)) {
    return `tirion.home has no settings file (${file}): run \`pbm setup\``;
  }
  let have: string;
  try {
    have = readFileSync(file, "utf8");
  } catch {
    return `the settings file ${file} cannot be read: run \`pbm setup --force\``;
  }
  return have === tirionSettingsText(config) ? undefined : `the settings file ${file} does not match the config (tirion.model, tirion.effort): run \`pbm setup\``;
}

export interface SetupResult {
  readonly lines: readonly string[];
  /** 0 done, 1 a file that differs was left alone. */
  readonly exitCode: 0 | 1;
}

function ensureFolder(path: string, lines: string[]): void {
  if (existsSync(path)) {
    chmodSync(path, 0o700);
    lines.push(`kept   ${path} (mode 0700)`);
    return;
  }
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  lines.push(`made   ${path} (mode 0700)`);
}

/**
 * `pbm setup`: `<tirion.home>/config/user-settings.toml` (0600) and `<tirion.home>/home` (0700). A file that already differs is
 * not overwritten unless `force`.
 */
export function runSetup(config: Pick<PbmConfig, "tirion">, options: { readonly force: boolean }): SetupResult {
  const text = tirionSettingsText(config);
  const home = config.tirion.home;
  const lines: string[] = [];
  ensureFolder(home, lines);
  ensureFolder(join(home, "config"), lines);
  ensureFolder(tirionHomeFolder(home), lines);
  const file = tirionSettingsFile(home);
  if (existsSync(file)) {
    if (readFileSync(file, "utf8") === text) {
      chmodSync(file, 0o600);
      lines.push(`kept   ${file} (already what the config asks for, mode 0600)`);
      return { lines, exitCode: 0 };
    }
    if (!options.force) {
      lines.push(`left   ${file}: it differs from what the config asks for and was not changed; run \`pbm setup --force\` to replace it`);
      return { lines, exitCode: 1 };
    }
  }
  const replaced = existsSync(file);
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
  lines.push(`${replaced ? "replaced" : "wrote "} ${file} (mode 0600): model ${config.tirion.model}, effort ${config.tirion.effort}`);
  return { lines, exitCode: 0 };
}
