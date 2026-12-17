import { loadConfig } from "../../src/config/load.js";
import { main } from "../../src/cli/commands.js";
import { prepareFakePorts } from "../../src/fakes/index.js";
import { runNight } from "../../src/night/driver.js";
import type { NightResult } from "../../src/night/driver.js";
import type { HeartbeatTimer } from "../../src/night/heartbeat.js";
import type { NightPorts } from "../../src/night/ports.js";
import type { PbmWorld } from "./pbm-world.js";

export interface InProcessResult {
  readonly code: number;
  readonly out: readonly string[];
  readonly err: readonly string[];
}

/** `main` of the CLI in this process, on a world made by `createPbmWorld`: the same code as the child process runs. */
export async function mainIn(world: PbmWorld, args: readonly string[], extra: Readonly<Record<string, string>> = {}): Promise<InProcessResult> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, world.envFor(extra), { out: (line) => out.push(line), err: (line) => err.push(line) });
  return { code, out, err };
}

/** `pbm run --fake` in this process, with the ports of the night changed by `wrap` (to make one of them fail, say). */
export async function nightIn(world: PbmWorld, wrap: (ports: NightPorts) => NightPorts = (ports) => ports, options: { readonly newNight?: boolean; readonly signal?: AbortSignal; readonly heartbeatTimer?: HeartbeatTimer } = {}): Promise<NightResult> {
  const loaded = loadConfig(world.configPath);
  const env = world.envFor();
  const factory = await prepareFakePorts(loaded.config, env);
  return runNight({ config: loaded.config, configHash: loaded.hash, makePorts: (request) => wrap(factory(request)), env, ...(options.heartbeatTimer === undefined ? {} : { heartbeatTimer: options.heartbeatTimer }) }, { mode: "fake", newNight: options.newNight ?? false, ...(options.signal === undefined ? {} : { signal: options.signal }) });
}
