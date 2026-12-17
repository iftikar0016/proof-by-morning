// The real health check of SPEC 9.3: every service the night uses is asked at the same time, each with its own time limit, no
// retries and nothing that costs tokens. A detail names what failed in our own words; an answer's body, a header and a key never
// reach it.
import { execFile } from "node:child_process";
import type { HealthPort, HealthResult } from "../ports/health.js";

const DEFAULT_TIMEOUT_MS = 10_000;

export interface RealHealthOptions {
  /** The key of the agents; sent to the model API only. */
  readonly anthropicApiKey: string;
  readonly github: { readonly owner: string; readonly repo: string; readonly token: string };
  /** Whether SonarQube is asked (`sources.sonar.enabled`), and the host P5 uses. */
  readonly sonar: { readonly enabled: boolean; readonly host: string };
  /** `sandbox.tests === "local"`: with SonarQube off, nothing needs Docker. */
  readonly testsLocal: boolean;
  /** For tests only: never read from the config or the environment. */
  readonly modelApiUrl?: string;
  readonly providerUrl?: string;
  readonly githubUrl?: string;
  readonly dockerProgram?: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

interface Asked {
  readonly name: string;
  /** Undefined when the service is fine; otherwise why it is not. */
  readonly problem: string | undefined;
}

export class RealHealth implements HealthPort {
  readonly #options: RealHealthOptions;

  constructor(options: RealHealthOptions) {
    this.#options = options;
  }

  async check(): Promise<HealthResult> {
    const o = this.#options;
    const asks: Promise<Asked>[] = [this.#modelApi(), this.#provider()];
    if (!(o.testsLocal && !o.sonar.enabled)) {
      asks.push(this.#docker());
    }
    if (o.sonar.enabled) {
      asks.push(this.#sonar());
    }
    asks.push(this.#github());
    const answers = await Promise.all(asks);
    const failed = answers.filter((a) => a.problem !== undefined);
    if (failed.length === 0) {
      return { ok: true, detail: `all reachable: ${answers.map((a) => a.name).join(", ")}` };
    }
    return { ok: false, detail: failed.map((a) => `${a.name} ${a.problem ?? ""}`).join("; ") };
  }

  #modelApi(): Promise<Asked> {
    const o = this.#options;
    const url = `${o.modelApiUrl ?? "https://api.anthropic.com"}/v1/models?limit=1`;
    return this.#get("the model API", url, { "x-api-key": o.anthropicApiKey, "anthropic-version": "2023-06-01" }, (status) =>
      status === 401 || status === 403 ? "refused the key" : status >= 200 && status < 300 ? undefined : `answered ${status}`,
    );
  }

  #provider(): Promise<Asked> {
    return this.#get("Tirion's provider", this.#options.providerUrl ?? "https://api.anthropic.com", {}, (status) =>
      status < 500 ? undefined : `answered ${status}`,
    );
  }

  #sonar(): Promise<Asked> {
    const o = this.#options;
    return this.#get(
      "SonarQube",
      new URL("/api/system/status", o.sonar.host).toString(),
      {},
      (status) => (status >= 200 && status < 300 ? undefined : `answered ${status}`),
      async (response) => {
        let status: unknown;
        try {
          status = ((await response.json()) as { status?: unknown }).status;
        } catch {
          return "answered with something that is not its status";
        }
        return status === "UP" ? undefined : "is not up";
      },
    );
  }

  #github(): Promise<Asked> {
    const { owner, repo, token } = this.#options.github;
    const url = `${this.#options.githubUrl ?? "https://api.github.com"}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    return this.#get("GitHub", url, { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "proof-by-morning" }, (status) =>
      status === 401 || status === 403 ? "refused the token" : status >= 200 && status < 300 ? undefined : `answered ${status}`,
    );
  }

  /** `judge` reads the status code; `body`, when given, reads a good answer. Neither text is ever quoted in the result. */
  async #get(
    name: string,
    url: string,
    headers: Record<string, string>,
    judge: (status: number) => string | undefined,
    body?: (response: Response) => Promise<string | undefined>,
  ): Promise<Asked> {
    const timeoutMs = this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    try {
      const response = await (this.#options.fetch ?? fetch)(url, { method: "GET", redirect: "manual", headers, signal: AbortSignal.timeout(timeoutMs) });
      let problem = judge(response.status);
      if (problem === undefined && body !== undefined) {
        problem = await body(response);
      }
      await response.body?.cancel().catch(() => undefined);
      return { name, problem };
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      return { name, problem: timedOut ? "did not answer in time" : "could not be reached" };
    }
  }

  #docker(): Promise<Asked> {
    const program = this.#options.dockerProgram ?? "docker";
    const timeout = this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return new Promise((resolve) => {
      execFile(program, ["version", "--format", "{{.Server.Version}}"], { timeout, env: dockerEnv(), windowsHide: true }, (error) => {
        if (error === null) {
          resolve({ name: "Docker", problem: undefined });
        } else if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          resolve({ name: "Docker", problem: "is not installed" });
        } else if (error.killed === true) {
          resolve({ name: "Docker", problem: "did not answer in time" });
        } else {
          resolve({ name: "Docker", problem: "is not running" });
        }
      });
    });
  }
}

function dockerEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG"]) {
    const value = process.env[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  return env;
}
