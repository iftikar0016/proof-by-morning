import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../../src/cli/commands.js";
import type { Io } from "../../../src/cli/commands.js";
import { configSchema } from "../../../src/config/schema.js";
import { runSetup, tirionSettingsFile, tirionSettingsProblem, tirionSettingsText } from "../../../src/night/tirion-settings.js";
import { useTempDirs } from "../../helpers/tmp.js";

const tempDir = useTempDirs();

function configIn(dir: string, tirion: Record<string, unknown> = {}) {
  return configSchema.parse({ target: { repoPath: "/unused", github: { owner: "o", repo: "r" } }, tirion: { home: join(dir, "tirion-home"), ...tirion } });
}

const mode = (path: string): number => statSync(path).mode & 0o777;

describe("the settings text", () => {
  it("is the settings of SPEC 12.2 with the model and effort of the config", () => {
    const text = tirionSettingsText(configIn("/x", { model: "claude-haiku-5-5", effort: "high" }));
    expect(text).toContain('[provider_profiles.anthropic.authentication.primary]\nsource = "environment"\nname = "PBM_TIRION_PROVIDER_KEY"');
    expect(text).toContain('[model_profiles.pbm]\nprovider_profile = "anthropic"\nbase_model = "claude-haiku-5-5"\nreasoning_effort = "high"');
    expect(text).toContain('[model_profiles.pbm-utility]\nprovider_profile = "anthropic"\nbase_model = "claude-haiku-5-5"\nreasoning_effort = "low"');
    expect(text).toContain('[roles]\nbuild = "pbm"\nutility = "pbm-utility"');
    expect(text).toContain("[subagents]\nenabled = false");
    expect(text).toContain("[memory]\nenabled = false");
    expect(text).toContain("[telemetry]\nenabled = false");
    expect(text).toContain("hide_credentials_from_commands = true\nload_login_shell_environment = false");
    expect(tirionSettingsText(configIn("/x", { model: "claude-sonnet-5-5", effort: "max" }))).toContain('base_model = "claude-sonnet-5-5"\nreasoning_effort = "max"');
  });

  it.each(['a"b', "a b", "a\nb", "", "-x", "a=b", "x".repeat(65), "a]\n[evil]"])("the config refuses %j as a model or effort", (bad) => {
    expect(() => configIn("/x", { model: bad })).toThrow();
    expect(() => configIn("/x", { effort: bad })).toThrow();
  });

  it("the text maker refuses a word that got past the config", () => {
    const config = configIn("/x");
    expect(() => tirionSettingsText({ tirion: { ...config.tirion, model: 'x"\n[evil]' } })).toThrow(RangeError);
  });
});

describe("runSetup", () => {
  it("makes the settings file (0600) and the folders (0700) and says what it did", () => {
    const dir = tempDir();
    const config = configIn(dir);
    const done = runSetup(config, { force: false });
    expect(done.exitCode).toBe(0);
    const file = tirionSettingsFile(config.tirion.home);
    expect(readFileSync(file, "utf8")).toBe(tirionSettingsText(config));
    expect(mode(file)).toBe(0o600);
    expect(mode(config.tirion.home)).toBe(0o700);
    expect(mode(join(config.tirion.home, "config"))).toBe(0o700);
    expect(mode(join(config.tirion.home, "home"))).toBe(0o700);
    expect(done.lines.some((line) => line.includes(file) && line.includes("0600"))).toBe(true);
    expect(tirionSettingsProblem(config)).toBeUndefined();
  });

  it("keeps a file that is already right", () => {
    const config = configIn(tempDir());
    runSetup(config, { force: false });
    const again = runSetup(config, { force: false });
    expect(again.exitCode).toBe(0);
    expect(again.lines.join("\n")).toContain("kept");
  });

  it("does not overwrite a file that differs unless --force", () => {
    const config = configIn(tempDir());
    runSetup(config, { force: false });
    const file = tirionSettingsFile(config.tirion.home);
    writeFileSync(file, "mine\n");
    const refused = runSetup(config, { force: false });
    expect(refused.exitCode).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("mine\n");
    expect(tirionSettingsProblem(config)).toContain("run `pbm setup`");
    const forced = runSetup(config, { force: true });
    expect(forced.exitCode).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(tirionSettingsText(config));
    expect(forced.lines.join("\n")).toContain("replaced");
  });

  it("a settings file from another model says: run pbm setup", () => {
    const dir = tempDir();
    runSetup(configIn(dir), { force: false });
    expect(tirionSettingsProblem(configIn(dir, { model: "claude-sonnet-5-5" }))).toContain("does not match the config");
    expect(tirionSettingsProblem(configIn(tempDir()))).toContain("has no settings file");
  });
});

describe("pbm setup", () => {
  it("runs from the command line and prints what it did", async () => {
    const dir = tempDir();
    const file = join(dir, "pbm.config.json");
    writeFileSync(file, JSON.stringify({ target: { repoPath: "r", github: { owner: "o", repo: "r" } }, tirion: { home: "th" } }));
    const out: string[] = [];
    const io: Io = { out: (line) => out.push(line), err: (line) => out.push(`ERR ${line}`) };
    expect(await main(["setup", "--config", file], {}, io)).toBe(0);
    expect(out.join("\n")).toContain(join(dir, "th", "config", "user-settings.toml"));
    expect(out.join("\n")).not.toContain("ERR");
    expect(readFileSync(join(dir, "th", "config", "user-settings.toml"), "utf8")).toContain('base_model = "claude-haiku-5-5"');
    writeFileSync(join(dir, "th", "config", "user-settings.toml"), "other\n");
    expect(await main(["setup", "--config", file], {}, io)).toBe(1);
    expect(await main(["setup", "--force", "--config", file], {}, io)).toBe(0);
  });
});
