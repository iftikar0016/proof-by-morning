import { join } from "node:path";
import type { PbmConfig } from "../config/schema.js";
import type { EventLog } from "../log/events.js";
import type { ClockPort } from "../ports/clock.js";
import type { GitHubPort } from "../ports/github.js";
import type { GitPort } from "../ports/git.js";
import type { SonarPort } from "../ports/sonar.js";
import type { TestBoxPort, TestRun } from "../ports/testbox.js";
import type { TirionPort } from "../ports/tirion.js";
import { InvalidTransitionError, isAllowedTransition, isTerminal, setBugState } from "../state/ledger.js";
import type { LedgerStore } from "../state/ledger.js";
import type { BugKey, BugLedgerEntry, BugReport, BugState, Ledger, NightId, TriagedBug } from "../types.js";

/** Everything the steps of one night need from the outside. The driver builds it once; tests build it from fakes. */
export interface BugDeps {
  readonly nightId: NightId;
  readonly config: PbmConfig;
  /** Absolute path of `.pbm`. */
  readonly stateDir: string;
  readonly ledger: LedgerStore;
  readonly events: EventLog;
  readonly clock: ClockPort;
  readonly git: GitPort;
  readonly testbox: TestBoxPort;
  readonly sonar: SonarPort;
  readonly tirion: TirionPort;
  readonly github: GitHubPort;
  /** The cached run of the full suite at `baseSha` (P0, SPEC 7.1); the Skeptic checks it again. */
  readonly baseline: () => Promise<TestRun>;
  /**
   * Removes secrets (patterns, and the literal values in the environment) from text that leaves the machine: the PR title and
   * body, and the scan of a patch before it is published. Default: the patterns only.
   */
  readonly redact?: (text: string) => string;
  /** The literal secret values in the environment right now, for the scan of a patch. Default: none (the patterns still apply). */
  readonly secrets?: () => readonly string[];
}

const NIGHT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BUG_KEY = /^(?:gh-[0-9]{1,12}|sq-[A-Za-z0-9_-]{1,100})$/;

/** Folder and file names of one bug (SPEC 6.1). Built only from a night id and a bug key that passed the checks above. */
export class BugLayout {
  readonly dir: string;
  readonly key: BugKey;
  readonly #worktrees: string;

  constructor(stateDir: string, nightId: string, key: BugKey) {
    if (!NIGHT_ID.test(nightId) || !BUG_KEY.test(key)) {
      throw new Error("the night id or the bug key is not a plain name");
    }
    this.key = key;
    this.dir = join(stateDir, "nights", nightId, "bugs", key);
    this.#worktrees = join(stateDir, "worktrees", key);
  }

  get testPatch(): string {
    return join(this.dir, "test.patch");
  }

  fixPatch(attempt: number): string {
    return join(this.dir, `fix-a${attempt}.patch`);
  }

  memo(name: string): string {
    return join(this.dir, `${name}.json`);
  }

  worktree(name: "repro" | "proof" | "publish" | `a${number}`): string {
    return join(this.#worktrees, name);
  }

  scratch(attempt: number): string {
    return join(this.dir, `scratch-a${attempt}`);
  }
}

/** What one step knows while it runs. */
export interface StepContext extends BugDeps {
  readonly key: BugKey;
  readonly layout: BugLayout;
  readonly signal?: AbortSignal;
}

/** The tool arguments must name this night and a bug key of the right shape; another night's files are never read. */
export function stepContext(deps: BugDeps, args: { readonly nightId: unknown; readonly bugKey: unknown }, signal?: AbortSignal): StepContext {
  if (args.nightId !== deps.nightId) {
    throw new Error(`the step was started for night ${String(args.nightId)}, but this process runs night ${deps.nightId}`);
  }
  if (typeof args.bugKey !== "string" || !BUG_KEY.test(args.bugKey)) {
    throw new Error("the step was started with a bug key that is not gh-<n> or sq-<id>");
  }
  const key = args.bugKey as BugKey;
  return { ...deps, key, layout: new BugLayout(deps.stateDir, deps.nightId, key), ...(signal === undefined ? {} : { signal }) };
}

export function entryOf(ledger: Ledger, key: BugKey): BugLedgerEntry {
  const entry = ledger.bugs[key];
  if (entry === undefined) {
    throw new Error(`bug ${key} is not in the ledger`);
  }
  return entry;
}

/** The triaged bug and its main report (the one that has the bug's own key, else the first). */
export function bugOf(ledger: Ledger, key: BugKey): { readonly bug: TriagedBug; readonly report: BugReport } {
  const bug = ledger.backlog.find((candidate) => candidate.key === key);
  const report = bug?.reports.find((r) => r.key === key) ?? bug?.reports[0];
  if (bug === undefined || report === undefined) {
    throw new Error(`bug ${key} is not in the backlog of the ledger`);
  }
  return { bug, report };
}

/** How far along a bug is; a step that runs again after the bug moved on does not move it back. */
const PROGRESS: Readonly<Record<BugState, number>> = {
  queued: 0,
  reproducing: 1,
  reproduced: 2,
  fixing: 3,
  checking: 4,
  rejected: 5,
  accepted: 6,
  not_reproduced: 7,
  published: 7,
  publish_skipped_cap: 7,
  disputed: 7,
  unreviewed: 7,
  gave_up: 7,
  skipped_cap: 7,
  errored: 7,
};

/**
 * Moves the bug to `to` in the ledger, and logs `bug.state`, unless it is already there or already further on (a step
 * that runs again after a crash or a restart from the start: SPEC 5.1). A move the state machine does not allow from
 * a state that is not further on is a real error and is thrown.
 */
export async function settle(ctx: StepContext, to: BugState, reason?: string, attempt?: number): Promise<BugState> {
  let moved: BugState | undefined;
  const after = await ctx.ledger.update((ledger) => {
    const from = entryOf(ledger, ctx.key).state;
    moved = undefined;
    if (from === to || isTerminal(from)) {
      return ledger;
    }
    if (!isAllowedTransition(from, to)) {
      if (PROGRESS[from] >= PROGRESS[to]) {
        return ledger;
      }
      throw new InvalidTransitionError(ctx.key, from, to);
    }
    moved = from;
    return setBugState(ledger, ctx.key, to, reason, ctx.clock.now().toISOString());
  });
  if (moved !== undefined) {
    ctx.events.append("bug.state", { from: moved, to, ...(reason === undefined ? {} : { reason }) }, { bugKey: ctx.key, ...(attempt === undefined ? {} : { attempt }) });
  }
  return entryOf(after, ctx.key).state;
}

/** `step.started` and `step.finished` events for one step, with whether it was served from its memo. */
export function logStep(ctx: StepContext, step: string, attempt?: number): (data?: Record<string, unknown>) => void {
  const extra = { bugKey: ctx.key, ...(attempt === undefined ? {} : { attempt }) };
  ctx.events.append("step.started", { step }, extra);
  return (data = {}) => {
    ctx.events.append("step.finished", { step, ...data }, extra);
  };
}
