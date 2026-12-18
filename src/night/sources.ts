import { GitHubRest } from "../adapters/github-rest.js";
import { SonarRest } from "../adapters/sonar-rest.js";
import type { PbmConfig } from "../config/schema.js";
import type { GitHubPort } from "../ports/github.js";
import type { SonarPort } from "../ports/sonar.js";

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

/**
 * The real GitHub and SonarQube clients for the config. A source that is disabled has no client (undefined). The only
 * environment reads are `GITHUB_TOKEN` and `SONAR_TOKEN`, each used when set and not empty; no variable can change a base URL.
 */
export function realSources(config: PbmConfig, env: NodeJS.ProcessEnv): { readonly github: GitHubPort | undefined; readonly sonar: SonarPort | undefined } {
  const githubToken = nonEmpty(env.GITHUB_TOKEN);
  const github: GitHubPort | undefined = config.sources.github.enabled
    ? new GitHubRest({
        owner: config.target.github.owner,
        repo: config.target.github.repo,
        ...(config.publish.github === undefined ? {} : { publish: config.publish.github }),
        ...(githubToken === undefined ? {} : { token: githubToken }),
      })
    : undefined;
  const sonarSettings = config.sources.sonar;
  const sonarToken = nonEmpty(env.SONAR_TOKEN);
  const sonar: SonarPort | undefined =
    sonarSettings.enabled && sonarSettings.readIssues && sonarSettings.projectKey !== undefined
      ? new SonarRest({
          projectKey: sonarSettings.projectKey,
          ...(sonarSettings.organization === undefined ? {} : { organization: sonarSettings.organization }),
          ...(sonarToken === undefined ? {} : { token: sonarToken }),
        })
      : undefined;
  return { github, sonar };
}
