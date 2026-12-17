import { join } from "node:path";
import { TERMINAL_STATES } from "../types.js";
import type { BugKey, BugLedgerEntry, BugState, Ledger, NightId } from "../types.js";
import { atomicWriteJson, readJsonIfExists } from "./atomic.js";

export { TERMINAL_STATES };
export type { BugLedgerEntry, BugState, Ledger };

/**
 * Allowed transitions (SPEC 5.1). Terminal states have none.
 * `errored` is reachable from every non-terminal state; `gave_up` from every state a
 * running bug can be in when a cap hits (SPEC 9.1).
 */
export const ALLOWED_TRANSITIONS: Readonly<Record<BugState, readonly BugState[]>> = {
  queued: ["reproducing", "skipped_cap", "errored"],
  reproducing: ["reproduced", "not_reproduced", "gave_up", "errored"],
  reproduced: ["fixing", "gave_up", "errored"],
  fixing: ["checking", "gave_up", "errored"],
  checking: ["accepted", "rejected", "disputed", "unreviewed", "gave_up", "errored"],
  rejected: ["fixing", "gave_up", "errored"],
  accepted: ["published", "publish_skipped_cap", "errored"],
  not_reproduced: [],
  published: [],
  publish_skipped_cap: [],
  disputed: [],
  unreviewed: [],
  gave_up: [],
  skipped_cap: [],
  errored: [],
};

export class InvalidTransitionError extends Error {
  readonly key: BugKey;
  readonly from: BugState;
  readonly to: BugState;

  constructor(key: BugKey, from: BugState, to: BugState) {
    super(`bug ${key}: transition ${from} -> ${to} is not allowed`);
    this.name = "InvalidTransitionError";
    this.key = key;
    this.from = from;
    this.to = to;
  }
}

export function isAllowedTransition(from: BugState, to: BugState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function isTerminal(state: BugState): boolean {
  return TERMINAL_STATES.includes(state);
}

/**
 * Pure: the ledger with `key` moved to `to`. Throws `InvalidTransitionError` if the
 * state machine does not allow it (including a move to the state it is already in),
 * and `Error` if the bug is not in the ledger. `reason` replaces the stored reason;
 * without one the stored reason is cleared, so it always belongs to the last change.
 */
export function setBugState(
  ledger: Ledger,
  key: BugKey,
  to: BugState,
  reason?: string,
  now: string = new Date().toISOString(),
): Ledger {
  const entry = ledger.bugs[key];
  if (entry === undefined) {
    throw new Error(`bug ${key} is not in the ledger`);
  }
  if (!isAllowedTransition(entry.state, to)) {
    throw new InvalidTransitionError(key, entry.state, to);
  }
  const next: { -readonly [K in keyof BugLedgerEntry]: BugLedgerEntry[K] } = {
    ...entry,
    state: to,
    updatedAt: now,
  };
  delete next.reason;
  if (reason !== undefined) {
    next.reason = reason;
  }
  return { ...ledger, bugs: { ...ledger.bugs, [key]: next } };
}

function parseLedger(raw: unknown): Ledger {
  const candidate = raw as Partial<Ledger> | null;
  if (
    candidate === null ||
    typeof candidate !== "object" ||
    candidate.version !== 1 ||
    typeof candidate.nightId !== "string" ||
    typeof candidate.bugs !== "object" ||
    candidate.bugs === null
  ) {
    throw new Error("ledger file is not a version 1 ledger");
  }
  return candidate as Ledger;
}

/** The ledger of one night at `<stateDir>/nights/<nightId>/ledger.json` (SPEC 6.1). */
export class LedgerStore {
  private current: { nightId: NightId; path: string } | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private last: Ledger | undefined;
  private readonly stateDir: string;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
  }

  pathFor(nightId: NightId): string {
    return join(this.stateDir, "nights", nightId, "ledger.json");
  }

  /** Read the night's ledger and make it the one `update` works on. `undefined` if there is none. */
  async load(nightId: NightId): Promise<Ledger | undefined> {
    const path = this.pathFor(nightId);
    let ledger: Ledger | undefined;
    try {
      ledger = await readJsonIfExists(path, parseLedger);
    } catch (error) {
      // The file is left exactly as it is: it may be all that is left of a night.
      const why = error instanceof SyntaxError ? "it is not valid JSON" : error instanceof Error ? error.message.split("\n")[0]?.slice(0, 200) ?? "unreadable" : "unreadable";
      throw new Error(`the ledger of night ${nightId} cannot be used: ${path} is not valid (${why}). Nothing was changed. Restore the file from a copy, or start another night with --new`, { cause: error });
    }
    if (ledger !== undefined) {
      this.current = { nightId, path };
      this.last = ledger;
    }
    return ledger;
  }

  /** The ledger as this store last read or wrote it, for code that cannot wait (a synchronous callback). */
  latest(): Ledger | undefined {
    return this.last;
  }

  /** Write a new night's first ledger. Refuses to overwrite an existing one. */
  async create(initial: Ledger): Promise<Ledger> {
    const path = this.pathFor(initial.nightId);
    if ((await readJsonIfExists(path)) !== undefined) {
      throw new Error(`a ledger already exists for night ${initial.nightId}`);
    }
    await atomicWriteJson(path, initial);
    this.current = { nightId: initial.nightId, path };
    this.last = initial;
    return initial;
  }

  /**
   * Read the ledger from disk, apply the pure function `fn`, write the result
   * atomically and return it. Calls are run one after another. If `fn` throws, nothing
   * is written.
   */
  update(fn: (ledger: Ledger) => Ledger): Promise<Ledger> {
    const current = this.current;
    if (current === undefined) {
      return Promise.reject(new Error("no ledger loaded: call load() or create() first"));
    }
    const run = async (): Promise<Ledger> => {
      const ledger = await readJsonIfExists(current.path, parseLedger);
      if (ledger === undefined) {
        throw new Error(`ledger for night ${current.nightId} disappeared`);
      }
      const next = fn(ledger);
      if (next.nightId !== current.nightId) {
        throw new Error("update must not change nightId");
      }
      await atomicWriteJson(current.path, next);
      this.last = next;
      return next;
    };
    const result = this.chain.then(run, run);
    this.chain = result.catch(() => undefined);
    return result;
  }
}
