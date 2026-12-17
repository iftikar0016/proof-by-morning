#!/usr/bin/env node
import { InterruptSignal } from "../night/interrupt.js";
import { main, stdIo } from "./commands.js";

// SIGINT and SIGTERM (docs/SPEC.md 6.5): the first one aborts the run, which saves the night, logs `night.interrupted`, releases the
// lock and exits 130. A second one while that is going on ends the process at once, with the same code: the night is then left
// as a killed one is, and the next run resumes it.
const controller = new AbortController();
for (const name of ["SIGINT", "SIGTERM"] as const) {
  process.on(name, () => {
    if (controller.signal.aborted) {
      process.exit(130);
    }
    controller.abort(new InterruptSignal(name));
  });
}

const code = await main(process.argv.slice(2), process.env, stdIo, { signal: controller.signal, tty: process.stdout.isTTY === true });
// Omega and the supervisor can leave timers behind; everything that matters is on disk by now.
process.exit(code);
