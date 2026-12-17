// Child process: appends events as fast as it can until it is killed.
import { EventLog } from "../../src/log/events.js";

const file = process.argv[2];
if (file === undefined) {
  throw new Error("usage: event-writer <file>");
}
const log = EventLog.open(file, { nightId: "2026-12-18" });
log.append("heartbeat", { intervalMs: 15000, filler: "x".repeat(50_000) });
console.log("ready");
for (;;) {
  log.append("heartbeat", { intervalMs: 15000, filler: "x".repeat(50_000) });
}
