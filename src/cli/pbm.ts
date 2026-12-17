#!/usr/bin/env node
import { main, stdIo } from "./commands.js";

const code = await main(process.argv.slice(2), process.env, stdIo);
// Omega and the supervisor can leave timers behind; everything that matters is on disk by now.
process.exit(code);
