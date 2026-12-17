import { ProviderAuthError, TransientOutageError } from "../agents/provider.js";
import { GitError, PatchDoesNotApplyError } from "../ports/git.js";
import { SourceAuthError, SourceConfigError, SourceUnavailableError } from "../ports/source-errors.js";
import { SonarSetupError, SonarUnavailableError } from "../ports/sonar.js";
import { DependencyCopyError } from "../ports/tirion.js";
import { TestBoxError } from "../ports/testbox.js";
import { BaselineNotGreenError } from "../roles/errors.js";
import { TirionFailedError, TirionOutageError } from "../roles/tirion-call.js";

/** The workflow ended as a success but no ending step ran: it should be impossible with the fallback edges (SPEC 5.3). */
export class NoTerminalStepError extends Error {
  constructor() {
    super("no terminal step");
    this.name = "NoTerminalStepError";
  }
}

/**
 * - `auth`: the model API or an issue source refused the key, or the issue source's repository or project does not exist.
 *   Stops the night: it will not fix itself (SPEC 9.3).
 * - `disk`: the disk is full. Stops the night.
 * - `infra`: a tool of the machine or the network is broken, or an outage outlasted its budget. Says nothing about the bug.
 * - `bug`: anything else a tool threw.
 */
export type FailureKind = "auth" | "disk" | "infra" | "bug";

function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  while (current !== undefined && current !== null && chain.length < 8 && !chain.includes(current)) {
    chain.push(current);
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return chain;
}

const NO_SPACE = /ENOSPC|No space left on device/i;

/** What the system and undici say when a connection cannot be made, drops or goes quiet: about the network, not about the bug. */
const CONNECTION_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function isConnectionFault(error: unknown): boolean {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && CONNECTION_CODES.has(code);
}

export function classifyFailure(error: unknown): FailureKind {
  const chain = causeChain(error);
  if (chain.some((e) => e instanceof ProviderAuthError || e instanceof SourceAuthError || e instanceof SourceConfigError || e instanceof SonarSetupError)) {
    return "auth";
  }
  if (chain.some((e) => (e as { code?: unknown } | null)?.code === "ENOSPC" || (e instanceof Error && NO_SPACE.test(e.message)))) {
    return "disk";
  }
  const infra = chain.some(
    (e) =>
      isConnectionFault(e) ||
      e instanceof TestBoxError ||
      e instanceof DependencyCopyError ||
      e instanceof SonarUnavailableError ||
      e instanceof SourceUnavailableError ||
      (e instanceof GitError && !(e instanceof PatchDoesNotApplyError)) ||
      e instanceof BaselineNotGreenError ||
      e instanceof TirionOutageError ||
      e instanceof TirionFailedError ||
      e instanceof TransientOutageError ||
      e instanceof NoTerminalStepError,
  );
  return infra ? "infra" : "bug";
}

const KEY_REFUSED = "the model API refused the key (HTTP 401 or 403); set a valid ANTHROPIC_API_KEY and run pbm again";

/**
 * The stop line of a failure of kind `auth`. The model API's refusal names the key; any other error says what it says, redacted,
 * and what to do: a refused token names its variable, a missing project or repository names the config field.
 */
export function authStopLine(error: unknown, redact: (text: string) => string): string {
  const chain = causeChain(error);
  if (chain.some((e) => e instanceof ProviderAuthError)) {
    return KEY_REFUSED;
  }
  const found = chain.find((e) => e instanceof SourceAuthError || e instanceof SourceConfigError || e instanceof SonarSetupError);
  const message = redact(found instanceof Error ? found.message.replace(/\s+/g, " ").trim() : describeError(error));
  const sonar = chain.some((e) => e instanceof SonarSetupError) || message.includes("SonarQube");
  if (found instanceof SourceAuthError) {
    return `${message}; set a valid ${sonar ? "SONAR_TOKEN" : "GITHUB_TOKEN"} and run pbm again`;
  }
  if (found instanceof SourceConfigError) {
    return sonar
      ? `${message}; check sources.sonar.projectKey and sources.sonar.organization in the config`
      : `${message}; check target.github.owner and target.github.repo in the config`;
  }
  return message;
}

/** Failures in a row at one step before the bug is `errored`: infrastructure 3, anything else 2 (SPEC 9.3, task 09). */
export const MAX_INFRA_FAILURES = 3;
export const MAX_BUG_FAILURES = 2;

/** Remembers the last error thrown inside the workflow's tools or its model, whose type Omega's failed step no longer has. */
export class FailureTap {
  #last: unknown;

  record = (error: unknown): void => {
    this.#last = error;
  };

  /** The last error since the previous `take`, or undefined. */
  take(): unknown {
    const error = this.#last;
    this.#last = undefined;
    return error;
  }
}

/** A short single-line description of an error; the caller redacts it. */
export function describeError(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return text.replace(/\s+/g, " ").trim().slice(0, 300);
}
