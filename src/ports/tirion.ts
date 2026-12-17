// The Tirion port, as in docs/SPEC.md section 4.2.
import type { BugKey, Untrusted } from "../types.js";

export interface TirionRequest {
  readonly role: "reproducer" | "fixer";
  readonly bugKey: BugKey;
  /** 0 for the reproducer. */
  readonly attempt: number;
  /** Absolute path; Tirion runs with `--cd <worktree>`. */
  readonly worktree: string;
  /** Built by roles/*.ts (SPEC 12.3). Sent on stdin, never in argv. */
  readonly prompt: string;
  readonly timeoutMs: number;
  /**
   * The try number of the first try, taken from the ledger counter so that a session id is never
   * reused after a restart. Retries after exit 75 count up from it. Default 1.
   */
  readonly firstTry?: number;
  /** Epoch milliseconds. Waits for an outage to end never run past it (SPEC 9.3). */
  readonly deadlineAt?: number;
}

export type TirionStatus = "ok" | "failed" | "retryable" | "timed_out" | "cancelled";

export interface TirionResult {
  /** ok: exit 0. retryable: exit 75. timed_out: 143 or an Omega timeout. cancelled: 130 or an Omega cancel. failed: anything else. */
  readonly status: TirionStatus;
  /** Exit code of the last try. */
  readonly exitCode: number;
  /** From --output-last-message; empty text when there is none. */
  readonly finalText: Untrusted;
  /** result-json `.outcome.status` of the last try, when the file could be read. */
  readonly outcome?: string;
  /** The `--session-id` of the last try. */
  readonly sessionId: string;
  /** Sum of the cost every try reported (`usage.session.estimated_usd_micros`); undefined when none did. */
  readonly costUsd?: number;
  /** Tries whose result carried no cost: their spend is bounded only by the per-call cap. */
  readonly unmeasuredTries: number;
  /** Tries made: 1 plus one per exit 75 that was waited out. */
  readonly tries: number;
  /** Why a `failed` or `retryable` result is not better, written by our code or the `error` string Tirion reported. */
  readonly reason?: string;
  /** Wall time of the whole call, waits included. */
  readonly durationMs: number;
  /** Time spent waiting for an outage to end. */
  readonly waitedMs: number;
  /** Last 4 KB of stderr of the last try, redacted. */
  readonly stderrTail: string;
}

export interface TirionPort {
  run(req: TirionRequest, signal?: AbortSignal): Promise<TirionResult>;
  /**
   * The result of a call of this role and attempt that ran to its end and succeeded while no process was left to record it
   * (the orchestrator was killed between Tirion's exit and its own bookkeeping), found on disk from the tries that started at
   * `firstTry`; or undefined. It never starts anything. It lets a restart keep a finished, paid call instead of paying for it
   * again (SPEC 6.3).
   */
  adopt?(req: TirionRequest, firstTry: number): TirionResult | undefined;
  /**
   * Removes what the port put into a worktree for a call (the copy of the dependency folder). Called before a worktree is
   * diffed, whatever happened to the call, so a call that was killed leaves nothing for the patch.
   */
  release?(worktree: string): void;
}

/** The dependency folder could not be copied into a worktree: a fault of this machine (disk, rights), never a verdict on the bug. */
export class DependencyCopyError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DependencyCopyError";
  }
}
