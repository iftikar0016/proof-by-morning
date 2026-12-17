// Errors of the issue sources (GitHub and SonarQube, task 11). `classifyFailure` in src/night/failures.ts reads them: the
// first two are about the service and the machine, the last one about the configuration.

/**
 * GitHub or SonarQube could not be asked, even after the retries: a 5xx, a 429 or rate limit, no connection, a time limit,
 * an answer that is not the expected JSON, or an answer over the size limit. Infrastructure (`infra`): it says nothing about
 * the bug, and it ends the step.
 */
export class SourceUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SourceUnavailableError";
  }
}

/**
 * The service refused the token: a 401, or a 403 that is not a rate limit. `auth` (stops the night): a bad token will not
 * fix itself, and the night must not carry on without the backlog.
 */
export class SourceAuthError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SourceAuthError";
  }
}

/**
 * The repository or project does not exist (a 404), issues are switched off for it (a 410), or a redirect would take the token
 * to another host. `auth` (stops the night) too: a wrong name will not fix itself. Nothing is renamed or guessed; the config is
 * what the operator must fix.
 */
export class SourceConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SourceConfigError";
  }
}
