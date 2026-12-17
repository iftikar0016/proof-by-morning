import { readFileSync } from "node:fs";
import type { HealthPort, HealthResult } from "../ports/health.js";

/**
 * HealthPort for `--fake` mode and tests. Without a script every check passes. With one (a JSON file holding a list of
 * `true` and `false`) check number N answers the N-th entry of the list, and every check after the list ends passes: so a
 * test can have an outage that ends, or (a list of `false`) an outage that lasts longer than any run would wait.
 */
export class FakeHealth implements HealthPort {
  readonly #answers: readonly boolean[];
  #asked = 0;

  constructor(answers: readonly boolean[] = []) {
    this.#answers = answers;
  }

  /** Reads `FAKE_HEALTH_SCRIPT` style files: `[false, false, true]`. */
  static fromFile(file: string): FakeHealth {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      throw new Error(`FAKE_HEALTH_SCRIPT ${file} could not be read as JSON: ${error instanceof Error ? error.message : "unknown error"}`, { cause: error });
    }
    if (!Array.isArray(raw) || !raw.every((entry) => typeof entry === "boolean")) {
      throw new Error(`FAKE_HEALTH_SCRIPT ${file} is not a list of true and false`);
    }
    return new FakeHealth(raw);
  }

  get asked(): number {
    return this.#asked;
  }

  check(): Promise<HealthResult> {
    const answer = this.#answers[this.#asked] ?? true;
    this.#asked += 1;
    return Promise.resolve({ ok: answer, detail: answer ? "fake health check passed" : "fake health check failed" });
  }
}
