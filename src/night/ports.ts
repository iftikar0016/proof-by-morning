import type { ModelProvider } from "@future-agi/omega-core";
import type { Clock } from "../agents/provider.js";
import type { PbmConfig } from "../config/schema.js";
import type { EventLog } from "../log/events.js";
import type { GitHubPort } from "../ports/github.js";
import type { GitPort } from "../ports/git.js";
import type { HealthPort } from "../ports/health.js";
import type { SonarPort } from "../ports/sonar.js";
import type { TestBoxPort } from "../ports/testbox.js";
import type { TirionPort } from "../ports/tirion.js";
import type { LedgerStore } from "../state/ledger.js";
import type { NightId } from "../types.js";

/** Everything the night talks to outside this process, in one place, so a run is fake or real as a whole. */
export interface NightPorts {
  readonly mode: "fake" | "real";
  readonly git: GitPort;
  readonly testbox: TestBoxPort;
  readonly sonar: SonarPort;
  readonly github: GitHubPort;
  readonly tirion: TirionPort;
  readonly health: HealthPort;
  /** The model the three agents run on, before the metering and memo wrapper. */
  readonly model: ModelProvider;
  /** Time and waiting. Fake runs wait in virtual time: an outage is lived through at once and never takes real minutes. */
  readonly clock: Clock;
  /**
   * Marks the Tirion sessions a dead run left as running as failed, and says how many (SPEC 6.5 step 2). It kills nothing: the
   * processes are `recoverNightOrphans`'s. Absent when the ports have no sessions.
   */
  sweepStaleSessions?(reason: string): Promise<number>;
  /** Stops what the ports started (the Tirion supervisor). */
  dispose(): void;
}

/** What a ports factory is given once the night is known. */
export interface PortsRequest {
  readonly nightId: NightId;
  readonly config: PbmConfig;
  /** Absolute path of `.pbm`. */
  readonly stateDir: string;
  readonly ledger: LedgerStore;
  readonly events: EventLog;
  /** Removes secrets from text that is written anywhere. */
  readonly redact: (text: string) => string;
  /** The abort signal of the night, for ports that start containers. */
  readonly signal?: AbortSignal;
}

export type PortsFactory = (request: PortsRequest) => NightPorts;
