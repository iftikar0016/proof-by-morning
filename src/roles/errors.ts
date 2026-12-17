/**
 * The baseline run (P0) is red or cannot be used when a step needs it. Not the bug's fault and not the attempt's: the step
 * fails, nothing is recorded, and the driver decides what the night does (SPEC 7.1, 9.3).
 */
export class BaselineNotGreenError extends Error {
  constructor(detail: string) {
    super(`the baseline is not usable, so nothing can be judged against it: ${detail}`);
    this.name = "BaselineNotGreenError";
  }
}
