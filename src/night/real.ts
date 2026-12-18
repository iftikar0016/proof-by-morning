// Every port of a real run (docs/SPEC.md 8, 12): the counterpart of `prepareFakePorts`. Everything that can be checked is checked
// here, now and before anything is written, and all problems are returned together, one line each.
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { GitCli } from "../adapters/git-cli.js";
import { GitHubRest } from "../adapters/github-rest.js";
import { SonarCloud } from "../adapters/sonar-cloud.js";
import { SonarDisabled } from "../adapters/sonar-disabled.js";
import { SonarRest } from "../adapters/sonar-rest.js";
import { scratchKey, SonarScratch } from "../adapters/sonar-scratch.js";
import { DockerTestBox } from "../adapters/testbox-docker.js";
import { LocalTestBox } from "../adapters/testbox-local.js";
import { guardsDir, OmegaTirionAdapter, tirionPath } from "../adapters/tirion-omega.js";
import { createAgentModel } from "../agents/models.js";
import { systemClock } from "../agents/provider.js";
import type { PbmConfig } from "../config/schema.js";
import type { SonarPort } from "../ports/sonar.js";
import { checkExecutableOverride, resolveSystemExecutable } from "../util/executables.js";
import { remainingUsd } from "./caps.js";
import { RealHealth } from "./health.js";
import type { NightPorts, PortsFactory } from "./ports.js";
import { tirionSettingsProblem, TIRION_PROVIDER_KEY_VARIABLE } from "./tirion-settings.js";

/** `pbm run` could not start for these reasons; each is one line. Nothing was written. */
export class RealPreflightError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`a real run cannot start: ${problems.length} problem(s): ${problems.join("; ")}`);
    this.name = "RealPreflightError";
    this.problems = problems;
  }
}

export interface RealOptions {
  /** `--allow-local-tests`: tests written by an agent run unsandboxed on this machine. */
  readonly allowLocalTests: boolean;
  /** For tests only: stand-ins for the services, never read from the config or the environment. */
  readonly urls?: { readonly github?: string; readonly sonar?: string; readonly modelApi?: string; readonly provider?: string };
  readonly fetch?: typeof fetch;
  /** For tests only: added to Tirion's own environment (the variables of fake-tirion). */
  readonly tirionEnv?: Readonly<Record<string, string>>;
}

export const LOCAL_TESTS_WARNING =
  "warning: sandbox.tests is \"local\" (--allow-local-tests): tests written by an agent are run unsandboxed on this machine";

/** The warnings a night starts with: they go to stderr, to the first event and to the report. */
export function realRunWarnings(config: Pick<PbmConfig, "sandbox">): string[] {
  return config.sandbox.tests === "local" ? [LOCAL_TESTS_WARNING] : [];
}

function isSet(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name];
  return value !== undefined && value !== "";
}

/** The keys a real run needs, by name only. */
export function missingKeys(config: Pick<PbmConfig, "sources">, env: NodeJS.ProcessEnv): string[] {
  const names = ["GITHUB_TOKEN", "ANTHROPIC_API_KEY", TIRION_PROVIDER_KEY_VARIABLE, ...(config.sources.sonar.enabled ? ["SONAR_TOKEN"] : [])];
  return names.filter((name) => !isSet(env, name));
}

interface Origin {
  readonly owner: string;
  readonly repo: string;
  readonly credentials: boolean;
}

function ownerAndRepo(path: string): { readonly owner: string; readonly repo: string } | undefined {
  const parts = path.split("/").filter((part) => part !== "");
  if (parts.length !== 2) {
    return undefined;
  }
  const owner = parts[0] ?? "";
  let repo = parts[1] ?? "";
  if (repo.endsWith(".git")) {
    repo = repo.slice(0, -4);
  }
  return owner === "" || repo === "" ? undefined : { owner, repo };
}

/** `https://github.com/o/r(.git)`, `ssh://git@github.com/o/r`, `git@github.com:o/r.git`; anything else is undefined. */
export function githubOrigin(url: string): Origin | undefined {
  if (url.includes("://")) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return undefined;
    }
    if (parsed.hostname.toLowerCase() !== "github.com" || !["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) {
      return undefined;
    }
    const found = ownerAndRepo(parsed.pathname);
    const web = parsed.protocol === "https:" || parsed.protocol === "http:";
    return found === undefined ? undefined : { ...found, credentials: parsed.password !== "" || (web && parsed.username !== "") };
  }
  const colon = url.indexOf(":");
  if (colon < 0 || url.startsWith("/") || url.startsWith(".")) {
    return undefined;
  }
  const host = url.slice(0, colon);
  const at = host.lastIndexOf("@");
  const user = at < 0 ? "" : host.slice(0, at);
  if (host.slice(at + 1).toLowerCase() !== "github.com" || user.includes(":")) {
    return undefined;
  }
  const found = ownerAndRepo(url.slice(colon + 1));
  return found === undefined ? undefined : { ...found, credentials: false };
}

async function originProblem(config: Pick<PbmConfig, "target">): Promise<string | undefined> {
  const clone = config.target.repoPath;
  const wanted = `${config.target.github.owner}/${config.target.github.repo}`;
  if (!existsSync(join(clone, ".git"))) {
    return `the target clone ${clone} does not exist or is not a git clone`;
  }
  let urls: { readonly fetch: readonly string[]; readonly push: readonly string[] };
  try {
    urls = await new GitCli({ repoPath: clone, worktreeRoot: clone, readOnly: true }).remoteUrls();
  } catch {
    return `git could not say where origin of the target clone ${clone} goes (no remote named origin, or a config that is refused)`;
  }
  if (urls.fetch.length !== 1 || urls.push.length !== 1) {
    return `origin of the target clone has ${urls.fetch.length} fetch url(s) and ${urls.push.length} push url(s), not exactly one of each`;
  }
  for (const url of [...urls.fetch, ...urls.push]) {
    const origin = githubOrigin(url);
    if (origin?.credentials === true) {
      return "origin of the target clone has credentials in its url: take them out (the url is not shown here)";
    }
    if (origin === undefined || `${origin.owner}/${origin.repo}`.toLowerCase() !== wanted.toLowerCase()) {
      return `origin of the target clone is not the GitHub repository ${wanted} of the config`;
    }
  }
  return undefined;
}

/** A fork night in `draft-pr` mode: the fork is not the target, the token can push to it and its base branch exists. No call in `dry-run`. */
async function publishProblems(config: PbmConfig, env: NodeJS.ProcessEnv, options: RealOptions): Promise<string[]> {
  const fork = config.publish.github;
  if (fork === undefined || config.publish.mode !== "draft-pr") {
    return [];
  }
  const target = config.target.github;
  if (`${fork.owner}/${fork.repo}`.toLowerCase() === `${target.owner}/${target.repo}`.toLowerCase()) {
    return [`publish.github is the same repository as target.github: leave publish.github out`];
  }
  if (!isSet(env, "GITHUB_TOKEN")) {
    return [];
  }
  const rest = new GitHubRest({
    owner: target.owner,
    repo: target.repo,
    publish: fork,
    token: valueOf(env, "GITHUB_TOKEN"),
    ...(options.urls?.github === undefined ? {} : { baseUrl: options.urls.github }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  return rest.publishProblems(config.target.baseBranch);
}

function tirionCommandProblem(config: Pick<PbmConfig, "tirion">): string | undefined {
  const command = config.tirion.command;
  try {
    if (command.includes("/")) {
      checkExecutableOverride("tirion.command", isAbsolute(command) ? command : join(process.cwd(), command));
    } else {
      resolveSystemExecutable(command, tirionPath().split(":"));
    }
    return undefined;
  } catch {
    return `the Tirion command ${JSON.stringify(command)} (tirion.command) does not exist or is not executable`;
  }
}

/** Everything wrong with a real run of this config, one line each; empty when it can start. Writes nothing. */
export async function realProblems(config: PbmConfig, env: NodeJS.ProcessEnv, options: RealOptions): Promise<string[]> {
  const problems: string[] = [];
  if (config.sandbox.tests === "local" && !options.allowLocalTests) {
    problems.push('sandbox.tests is "local": tests written by an agent would run unsandboxed on this machine; add --allow-local-tests to accept that');
  }
  const keys = missingKeys(config, env);
  if (keys.length > 0) {
    problems.push(`these environment variables are not set: ${keys.join(", ")}`);
  }
  const origin = await originProblem(config);
  if (origin !== undefined) {
    problems.push(origin);
  }
  for (const problem of await publishProblems(config, env, options)) {
    problems.push(problem);
  }
  const settings = tirionSettingsProblem(config);
  if (settings !== undefined) {
    problems.push(settings);
  }
  const command = tirionCommandProblem(config);
  if (command !== undefined) {
    problems.push(command);
  }
  return problems;
}

function valueOf(env: NodeJS.ProcessEnv, name: string): string {
  return env[name] ?? "";
}

/**
 * Checks everything a real run needs and returns the factory that builds its ports once the night is known. Throws
 * `RealPreflightError` with every problem, before anything is written.
 */
export async function prepareRealPorts(config: PbmConfig, env: NodeJS.ProcessEnv, options: RealOptions): Promise<PortsFactory> {
  const problems = await realProblems(config, env, options);
  if (problems.length > 0) {
    throw new RealPreflightError(problems);
  }
  const model = createAgentModel(config, "real", { env, ...(options.urls?.modelApi === undefined ? {} : { baseUrl: options.urls.modelApi }), ...(options.fetch === undefined ? {} : { fetch: options.fetch }) });
  const githubToken = valueOf(env, "GITHUB_TOKEN");
  const sonarToken = valueOf(env, "SONAR_TOKEN");

  return (request): NightPorts => {
    const stateRoot = join(request.stateDir, "real");
    const dependencies = join(config.target.repoPath, "node_modules");
    const docker =
      config.sandbox.tests === "docker"
        ? new DockerTestBox({
            command: config.target.testCommand,
            image: config.sandbox.image,
            memory: config.sandbox.memory,
            cpus: config.sandbox.cpus,
            nightId: request.nightId,
            stateDir: request.stateDir,
            reportDir: join(stateRoot, "reports"),
            testGlobs: config.target.testGlobs,
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          })
        : undefined;
    const tirion = new OmegaTirionAdapter({
      nightId: request.nightId,
      stateDir: request.stateDir,
      config,
      processEnv: env,
      remainingUsd: (req) => remainingUsd(request.ledger.latest(), config, req.firstTry === undefined ? undefined : String(req.firstTry)),
      redact: request.redact,
      // The Docker box's cache is made at the start of the night, after this adapter; without Docker it is the clone's own. With Docker it is the host's folder (`dependencies` of the box), not the container's.
      ...(docker !== undefined ? { dependencies: () => docker.dependencies } : existsSync(dependencies) ? { dependencies: realpathSync(dependencies) } : {}),
      ...(options.tirionEnv === undefined ? {} : { extraEnv: options.tirionEnv }),
      onWaiting: (info) => request.events.append("provider.waiting", { who: "tirion", status: info.status, attempt: info.attempt, delayMs: info.delayMs, waitedMs: info.waitedMs }),
    });
    const sonarSettings = config.sources.sonar;
    let sonar: SonarPort = new SonarDisabled();
    if (sonarSettings.enabled && sonarSettings.projectKey !== undefined) {
      const hostUrl = options.urls?.sonar;
      const rest = sonarSettings.readIssues
        ? new SonarRest({
            projectKey: sonarSettings.projectKey,
            ...(sonarSettings.organization === undefined ? {} : { organization: sonarSettings.organization }),
            token: sonarToken,
            ...(hostUrl === undefined ? {} : { baseUrl: hostUrl }),
            ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
          })
        : undefined;
      const scratch = new SonarScratch({
        projectKey: scratchKey(sonarSettings.projectKey),
        ...(sonarSettings.organization === undefined ? {} : { organization: sonarSettings.organization }),
        token: sonarToken,
        nightId: request.nightId,
        stateDir: request.stateDir,
        ...(hostUrl === undefined ? {} : { hostUrl }),
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      });
      sonar = new SonarCloud(rest, scratch);
    }
    return {
      mode: "real",
      git: new GitCli({
        repoPath: config.target.repoPath,
        worktreeRoot: join(request.stateDir, "worktrees"),
        helperDir: request.stateDir,
        github: { owner: config.target.github.owner, repo: config.target.github.repo },
        ...(config.publish.github === undefined ? {} : { publishTo: config.publish.github }),
        // Asked at each push or listing; a dry run never has one, so it can never send it.
        credentials: () => (config.publish.mode === "draft-pr" ? githubToken : undefined),
      }),
      // "local" is here only with --allow-local-tests.
      testbox:
        docker ??
        new LocalTestBox({
          command: config.target.testCommand,
          reportDir: join(stateRoot, "reports"),
          scratchDir: join(stateRoot, "scratch"),
          ...(existsSync(dependencies) ? { dependencies: realpathSync(dependencies) } : {}),
          testGlobs: config.target.testGlobs,
          pidfileDir: guardsDir(request.stateDir, request.nightId),
        }),
      sonar,
      github: new GitHubRest({
        owner: config.target.github.owner,
        repo: config.target.github.repo,
        ...(config.publish.github === undefined ? {} : { publish: config.publish.github }),
        token: githubToken,
        onLabelFailure: (number, reason) => request.events.append("pr.label_failed", { number, reason: request.redact(reason) }),
        ...(options.urls?.github === undefined ? {} : { baseUrl: options.urls.github }),
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      }),
      tirion,
      health: new RealHealth({
        anthropicApiKey: valueOf(env, "ANTHROPIC_API_KEY"),
        github: { owner: config.target.github.owner, repo: config.target.github.repo, token: githubToken },
        sonar: { enabled: sonarSettings.enabled, host: options.urls?.sonar ?? "https://sonarcloud.io" },
        testsLocal: config.sandbox.tests === "local",
        ...(options.urls?.modelApi === undefined ? {} : { modelApiUrl: options.urls.modelApi }),
        ...(options.urls?.provider === undefined ? {} : { providerUrl: options.urls.provider }),
        ...(options.urls?.github === undefined ? {} : { githubUrl: options.urls.github }),
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      }),
      model,
      clock: systemClock,
      sweepStaleSessions: async (reason) => (await tirion.sweepStaleSessions(reason)).length,
      dispose: () => tirion.dispose(),
    };
  };
}
